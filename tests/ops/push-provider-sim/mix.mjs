// production-mix: a production-shaped workload against the fake providers.
//
// Three tenants/apps at once — "big" (BIG_USERS) and two small ones (SMALL_USERS each) — with
//   1. a marketing segment blast on the big app (real path: segment → ClickHouse audience snapshot →
//      journey.entry → admission → scheduler → outbox → relay → send.push → worker),
//   2. steady transactional direct pushes (POST /v1/messages/push) on all three apps, each carrying a
//      probe timestamp so the fake measures accept → provider receipt latency,
//   3. SDK ingestion (/v1/track "purchase", /v1/devices/token) on small-b, and
//   4. an event-triggered journey on small-b firing from those purchase events.
// Provider behaviour: published latency, TRANSIENT_PCT 429/503, dead tokens (~DEAD_PCT, suffix "dead"),
// and an FCM per-minute quota on the big app's project only.
//
// Users/devices are seeded by SQL (and mirrored to ClickHouse profiles_mirror, which segments read).
// Runs inside the compose network:  ... --profile runner run --rm --no-deps -e ... runner node /sim/mix.mjs
import "./check-network.mjs";
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { Readable } from "node:stream";

const BASE = process.env.API_URL ?? "http://api:8080";
const CH = process.env.CLICKHOUSE_HTTP ?? "http://clickhouse:8123";
const CH_AUTH = process.env.CLICKHOUSE_AUTH ?? "nudgeon:nudgeon";
const PG = process.env.PG_URL ?? "postgres://nudgeon:nudgeon@postgres:5432/nudgeon";
const FAKE = process.env.FAKE_CONTROL ?? "http://fake-provider:9000";
const env = (k, d) => Number(process.env[k] ?? d);
const BIG_USERS = env("BIG_USERS", 1_000_000);
const SMALL_USERS = env("SMALL_USERS", 20_000);
const TX_RPS = env("TX_RPS", 60); // transactional direct pushes per second (all apps)
const TRACK_RPS = env("TRACK_RPS", 100); // track requests per second on small-b (10 events each)
const TOKEN_RPS = env("TOKEN_RPS", 5); // device token registrations per second on small-b
const PURCHASE_PCT = env("PURCHASE_PCT", 5); // share of tracked events that are "purchase" (trigger)
const TRANSIENT_PCT = env("TRANSIENT_PCT", 1.5);
const BIG_QUOTA_PER_MIN = env("BIG_QUOTA_PER_MIN", 180_000); // FCM project quota for the big app only
const WARMUP_S = env("WARMUP_S", 60); // traffic before the broadcast (baseline latency)
const COOLDOWN_S = env("COOLDOWN_S", 60); // traffic after the broadcast drained
const TIMEOUT_S = env("TIMEOUT_S", 3600);
const RUN = randomUUID().slice(0, 8);

const psql = (sql) => execFileSync("psql", [PG, "-Atc", sql], { encoding: "utf8", maxBuffer: 256 << 20 }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchRetry(url, init = {}, tries = 6) {
  for (let i = 1; ; i++) {
    try { return await fetch(url, { ...init, signal: AbortSignal.timeout(60000) }); } catch (e) {
      if (i >= tries) throw e;
      await sleep(500 * i);
    }
  }
}
async function req(method, path, { cookie, body, headers } = {}) {
  const res = await (method === "GET" ? fetchRetry : fetch)(`${BASE}${path}`, {
    method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, json, setCookie: res.headers.get("set-cookie") };
}
async function ch(sql, body) {
  const url = body ? `${CH}/?database=nudgeon&query=${encodeURIComponent(sql)}` : `${CH}/?database=nudgeon`;
  const res = await fetchRetry(url, { method: "POST", headers: { authorization: "Basic " + Buffer.from(CH_AUTH).toString("base64") }, body: body ?? sql, ...(body ? { duplex: "half" } : {}) });
  const text = await res.text();
  if (!res.ok) throw new Error(`CH ${res.status}: ${text.slice(0, 500)}`);
  return text.trim();
}
const fake = async (method, path, body) => (await fetchRetry(`${FAKE}${path}`, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined })).json();
const checks = [];
function ok(cond, msg) { checks.push({ ok: !!cond, msg }); console.log(cond ? "✓" : "✗", msg); if (!cond) process.exitCode = 1; }
function must(cond, msg) { ok(cond, msg); if (!cond) throw new Error(msg); }
async function until(fn, label, tries = 120, every = 1000) {
  for (let i = 0; i < tries; i++) { const v = await fn(); if (v) return v; await sleep(every); }
  throw new Error(`timeout: ${label}`);
}
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(1); };
const now = () => Date.now();

// ── setup: one tenant/app per label, credentials verified against the fake, server key
async function setupApp(label) {
  const s = await req("POST", "/v1/auth/signup", { body: { email: `mix-${RUN}-${label}@example.com`, password: "password123", name: `mix ${label}`, tenant_name: `mix-${RUN}-${label}` } });
  must(s.status === 201 || s.status === 200, `signup ${label} ${s.status}`);
  const app = { label, cookie: s.setCookie.split(";")[0], appId: s.json.app_id, tenantId: s.json.tenant_id, sdkKey: s.json.sdk_key, serverKey: s.json.server_key };
  if (!app.serverKey) app.serverKey = (await req("POST", `/v1/apps/${app.appId}/keys`, { cookie: app.cookie })).json.server_key;
  app.project = `mix-${RUN}-${label}`;
  app.topic = `io.nudgeon.mix.${label}`;
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1", privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  await req("PUT", `/v1/apps/${app.appId}/credentials`, { cookie: app.cookie, body: { kind: "push_fcm", service_account: {
    type: "service_account", project_id: app.project, private_key_id: RUN, private_key: rsa.privateKey,
    client_email: `sim@${app.project}.iam.gserviceaccount.com`, client_id: "1", token_uri: "https://oauth2.googleapis.com/token" } } });
  await req("PUT", `/v1/apps/${app.appId}/credentials`, { cookie: app.cookie, body: { kind: "push_apns", p8: ec.privateKey, key_id: "SIMKEY0001", team_id: "SIMTEAM001", bundle_id: app.topic, environment: "production" } });
  const creds = await until(async () => {
    const list = (await req("GET", `/v1/apps/${app.appId}/credentials`, { cookie: app.cookie })).json?.credentials ?? [];
    return ["push_fcm", "push_apns"].every((k) => list.some((c) => c.kind === k && c.status !== "unverified")) ? list : null;
  }, `credentials ${label}`, 90);
  must(creds.filter((c) => c.kind.startsWith("push_")).every((c) => c.status === "verified"), `${label}: credentials verified against the fake`);
  return app;
}

// ── seed: N users, ~2% with a second device, ~3% dead tokens, ~10% marketing opt-out, attribute spread
function seed(app, n) {
  const t = Date.now();
  psql(`INSERT INTO users (tenant_id, app_id, external_id, std_attrs, custom_attrs, subscriptions, status)
    SELECT '${app.tenantId}','${app.appId}','u-'||i, '{}'::jsonb,
      jsonb_build_object('tier', (ARRAY['gold','silver','bronze','bronze','none'])[1 + (i*7) % 5],
                         'country', (ARRAY['KR','KR','KR','JP','US','VN'])[1 + (i*13) % 6], 'age', 18 + (i*31) % 50),
      jsonb_build_object('push', CASE WHEN i % 10 = 3 THEN 'opted_out' ELSE 'opted_in' END), 'active'
    FROM generate_series(0, ${n} - 1) i`);
  // device 1 for everyone; device 2 (other platform) for i % 50 = 7. Dead tokens end with "dead".
  psql(`INSERT INTO devices (tenant_id, app_id, user_id, platform, push_token, os_permission)
    SELECT u.tenant_id, u.app_id, u.id, p.platform::device_platform,
      CASE WHEN p.platform = 'ios'
           THEN left(md5('${RUN}${app.label}a'||u.external_id||p.slot) || md5('${RUN}${app.label}b'||u.external_id||p.slot), 60)
                || CASE WHEN g.i % 100 < 3 THEN 'dead' ELSE right(md5(u.external_id||p.slot), 4) END
           ELSE 'fcm-${RUN}-${app.label}-'||u.external_id||'-'||p.slot || CASE WHEN g.i % 100 < 3 THEN '-dead' ELSE '' END END,
      'granted'
    FROM users u
    CROSS JOIN LATERAL (SELECT substring(u.external_id from 3)::int AS i) g
    CROSS JOIN LATERAL (VALUES (1, CASE WHEN g.i % 10 < 4 THEN 'ios' ELSE 'android' END),
                               (2, CASE WHEN g.i % 10 < 4 THEN 'android' ELSE 'ios' END)) AS p(slot, platform)
    WHERE u.tenant_id='${app.tenantId}' AND u.app_id='${app.appId}' AND (p.slot = 1 OR g.i % 50 = 7)`);
  psql(`ANALYZE users; ANALYZE devices`);
  return (Date.now() - t) / 1000;
}

// profiles_mirror is what segments read; stream PG → CH as CSV without holding 1M rows in memory.
async function mirror(app) {
  const sql = `COPY (SELECT u.tenant_id, u.app_id, u.id, u.external_id, u.std_attrs::text, u.custom_attrs::text,
      (u.subscriptions->>'push' = 'opted_in')::int, 1, 1,
      '[' || string_agg(DISTINCT '''' || d.platform::text || '''', ',') || ']', 'active',
      to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.MS')
    FROM users u JOIN devices d ON d.user_id = u.id
    WHERE u.tenant_id='${app.tenantId}' AND u.app_id='${app.appId}'
    GROUP BY u.tenant_id, u.app_id, u.id, u.external_id, u.std_attrs, u.custom_attrs, u.subscriptions) TO STDOUT WITH (FORMAT csv)`;
  const child = spawn("psql", [PG, "-Atc", sql], { stdio: ["ignore", "pipe", "inherit"] });
  await ch(`INSERT INTO profiles_mirror (tenant_id, app_id, user_id, external_id, std_attrs, custom_attrs, push_opt_in, os_permission_granted, token_active, platforms, status, updated_at) FORMAT CSV`, Readable.toWeb(child.stdout));
  return Number(await ch(`SELECT count() FROM profiles_mirror FINAL WHERE tenant_id='${app.tenantId}' AND app_id='${app.appId}'`));
}

// ── background traffic
function startLoad(apps, small) {
  const tx = []; // {app, message_id, t0, apiMs, status}
  const ingest = { track: [], token: [], errors: 0, statuses: {} };
  let stop = false;
  const users = Object.fromEntries(apps.map((a) => [a.label, a.n]));
  const txLoop = (async () => {
    const every = 1000 / TX_RPS;
    let next = now();
    while (!stop) {
      const app = apps[Math.floor(Math.random() * apps.length)];
      const i = Math.floor(Math.random() * users[app.label]);
      if (i % 100 >= 3) { // skip dead-token users so a probe measures delivery, not invalidation
        const t0 = now();
        req("POST", "/v1/messages/push", { headers: { authorization: `Bearer ${app.serverKey}`, "idempotency-key": randomUUID() },
          body: { external_id: `u-${i}`, title: "receipt", body: "order confirmed", category: "transactional", data: { probe_t0: String(t0) } } })
          .then((r) => tx.push({ app: app.label, message_id: r.json?.message_id, t0, apiMs: now() - t0, status: r.status }))
          .catch(() => tx.push({ app: app.label, t0, apiMs: now() - t0, status: 0 }));
      }
      next += every;
      await sleep(Math.max(0, next - now()));
    }
  })();
  const sb = small;
  const trackLoop = (async () => {
    const every = 1000 / TRACK_RPS;
    let next = now();
    while (!stop) {
      const batch = Array.from({ length: 10 }, () => {
        const i = Math.floor(Math.random() * sb.n);
        return { insert_id: randomUUID(), external_id: `u-${i}`, event: Math.random() * 100 < PURCHASE_PCT ? "purchase" : "view_item",
          properties: { sku: `s-${i % 97}` }, client_ts: new Date().toISOString() };
      });
      const t0 = now();
      req("POST", "/v1/track", { headers: { authorization: `Bearer ${sb.sdkKey}` }, body: { batch } })
        .then((r) => { ingest.track.push(now() - t0); ingest.statuses[r.status] = (ingest.statuses[r.status] ?? 0) + 1; if (r.status >= 300) ingest.errors++; })
        .catch(() => { ingest.errors++; ingest.statuses.network = (ingest.statuses.network ?? 0) + 1; });
      next += every;
      await sleep(Math.max(0, next - now()));
    }
  })();
  const tokenLoop = (async () => {
    while (!stop) {
      const t0 = now();
      req("POST", "/v1/devices/token", { headers: { authorization: `Bearer ${sb.sdkKey}` }, body: {
        device: { device_id: randomUUID(), platform: "android", app_version: "5.2.0", os_version: "15" },
        push_token: `fcm-${RUN}-new-${randomUUID()}`, os_permission: "granted", external_id: `new-${randomUUID().slice(0, 8)}` } })
        .then((r) => { ingest.token.push(now() - t0); ingest.statuses[`token ${r.status}`] = (ingest.statuses[`token ${r.status}`] ?? 0) + 1; if (r.status >= 300) ingest.errors++; })
        .catch(() => { ingest.errors++; });
      await sleep(1000 / TOKEN_RPS);
    }
  })();
  return { tx, ingest, stop: async () => { stop = true; await Promise.all([txLoop, trackLoop, tokenLoop]); await sleep(2000); } };
}

async function counts(app) {
  const outbox = Number(psql(`SELECT count(*) FROM journey_outbox WHERE tenant_id='${app.tenantId}' AND app_id='${app.appId}' AND stream='stream:send.push'`));
  const unpub = Number(psql(`SELECT count(*) FROM journey_outbox WHERE tenant_id='${app.tenantId}' AND app_id='${app.appId}' AND published_at IS NULL`));
  const [rows, terminal, sent, failed] = (await ch(`SELECT count(), uniqExact(idempotency_key), countIf(status='sent'), countIf(status='failed') FROM message_log WHERE tenant_id='${app.tenantId}' AND app_id='${app.appId}' FORMAT TSV`)).split("\t").map(Number);
  return { outbox, unpub, rows, terminal, sent, failed };
}

const main = async () => {
  console.log(`production-mix run=${RUN} big=${BIG_USERS} small=${SMALL_USERS}x2 tx=${TX_RPS}/s track=${TRACK_RPS}/s quota(big)=${BIG_QUOTA_PER_MIN}/min transient=${TRANSIENT_PCT}%`);
  await fake("POST", "/_reset");
  await fake("POST", "/_control", { light: true, latency_profile: "fixed", latency_ms: 0, fail_pct: 0, unreg_tokens: [], unreg_suffix: "dead", quota_by_project: {} });
  const big = await setupApp("big"), sa = await setupApp("small-a"), sb = await setupApp("small-b");
  big.n = BIG_USERS; sa.n = SMALL_USERS; sb.n = SMALL_USERS;
  const apps = [big, sa, sb];
  const seedS = {};
  for (const a of apps) seedS[a.label] = seed(a, a.n);
  const mirrored = {};
  for (const a of apps) mirrored[a.label] = await mirror(a);
  console.log(`  seeded ${JSON.stringify(seedS)}s, mirrored ${JSON.stringify(mirrored)}`);

  // Journeys: trigger journey on small-b (purchase → transactional push); blast on big (marketing, segment).
  const trig = await req("POST", `/v1/apps/${sb.appId}/journeys`, { cookie: sb.cookie, body: { name: "purchase thanks", definition: {
    entry: { type: "trigger", trigger_event: "purchase" }, nodes: [{ type: "message", push: { title: "thanks", body: "for your purchase" } }],
    exit: {}, settings: { category: "transactional", reentry: "always" } } } });
  must(trig.status === 201, `trigger journey ${trig.status}`);
  must([200, 201].includes((await req("POST", `/v1/apps/${sb.appId}/journeys/${trig.json.id}/activate`, { cookie: sb.cookie, body: { revision: trig.json.revision } })).status), "trigger journey activated");
  const seg = await req("POST", `/v1/apps/${big.appId}/segments`, { cookie: big.cookie, body: { name: "gold+silver KR/JP", definition: {
    version: 1, operator: "AND", groups: [{ operator: "AND", conditions: [
      { type: "attribute", key: "tier", op: "in", value: ["gold", "silver"] },
      { type: "attribute", key: "country", op: "in", value: ["KR", "JP"] }] }] } } });
  must(seg.status === 201 || seg.status === 200, `segment ${seg.status} ${JSON.stringify(seg.json).slice(0, 200)}`);
  const blast = await req("POST", `/v1/apps/${big.appId}/journeys`, { cookie: big.cookie, body: { name: "winter sale", definition: {
    entry: { type: "blast", segment_id: seg.json.id }, nodes: [{ type: "message", push: { title: "Winter sale", body: "up to 50% off" } }],
    exit: {}, settings: { category: "marketing", reentry: "never" } } } });
  must(blast.status === 201, `blast journey ${blast.status} ${JSON.stringify(blast.json).slice(0, 200)}`);
  const expectedAudience = Number(psql(`SELECT count(*) FROM users WHERE tenant_id='${big.tenantId}' AND app_id='${big.appId}'
    AND custom_attrs->>'tier' IN ('gold','silver') AND custom_attrs->>'country' IN ('KR','JP')`));
  const expectedBlastSends = Number(psql(`SELECT count(*) FROM devices d JOIN users u ON u.id=d.user_id WHERE u.tenant_id='${big.tenantId}' AND u.app_id='${big.appId}'
    AND u.custom_attrs->>'tier' IN ('gold','silver') AND u.custom_attrs->>'country' IN ('KR','JP') AND u.subscriptions->>'push'='opted_in'`));

  // Provider behaviour for the measured phase.
  await fake("POST", "/_reset");
  await fake("POST", "/_control", { light: true, latency_profile: "published", fail_pct: TRANSIENT_PCT, unreg_suffix: "dead",
    quota_by_project: { [big.project]: BIG_QUOTA_PER_MIN }, fcm_quota_retry_after: "window" });

  const t0 = now();
  const load = startLoad(apps, sb);
  console.log(`  warmup ${WARMUP_S}s of transactional + ingestion traffic`);
  await sleep(WARMUP_S * 1000);
  const tActivate = now();
  const act = await req("POST", `/v1/apps/${big.appId}/journeys/${blast.json.id}/activate`, { cookie: big.cookie, body: { revision: blast.json.revision } });
  const snapshotS = (now() - tActivate) / 1000;
  must([200, 201].includes(act.status), `blast activated (audience snapshot ${snapshotS}s) ${act.status} ${JSON.stringify(act.json).slice(0, 200)}`);
  const timeline = [];
  let tBroadcastDone = null;
  for (let last = 0; ; ) {
    const st = Number(psql(`SELECT count(*) FROM journey_states WHERE tenant_id='${big.tenantId}' AND app_id='${big.appId}' AND journey_id='${blast.json.id}'`));
    const done = Number(psql(`SELECT count(*) FROM journey_states WHERE tenant_id='${big.tenantId}' AND app_id='${big.appId}' AND journey_id='${blast.json.id}' AND status IN ('completed','failed','exited')`));
    const c = await counts(big);
    const bo = Number(psql(`SELECT count(*) FROM journey_outbox WHERE tenant_id='${big.tenantId}' AND app_id='${big.appId}' AND payload->>'journey_id'='${blast.json.id}'`));
    const bp = Number(psql(`SELECT count(*) FROM journey_outbox WHERE tenant_id='${big.tenantId}' AND app_id='${big.appId}' AND payload->>'journey_id'='${blast.json.id}' AND published_at IS NULL`));
    const bt = Number(await ch(`SELECT uniqExact(idempotency_key) FROM message_log WHERE tenant_id='${big.tenantId}' AND app_id='${big.appId}' AND journey_id='${blast.json.id}'`));
    const fs = await fake("GET", "/_stats");
    const bigFcm = fs.apps?.[`fcm:${big.project}`] ?? {}, bigApns = fs.apps?.[`apns:${big.topic}`] ?? {};
    timeline.push({ t: Math.round((now() - tActivate) / 1000), states: st, states_done: done, blast_outbox: bo, blast_unpublished: bp, blast_terminal: bt, app_outbox: c.outbox, app_terminal: c.terminal,
      provider_accepted_big: (bigFcm.accepted ?? 0) + (bigApns.accepted ?? 0), in_flight: fs.max_in_flight });
    if (now() - last > 15000) { last = now(); console.log("  ", JSON.stringify(timeline.at(-1))); }
    if (st >= expectedAudience && done >= st && bo > 0 && bp === 0 && bt >= bo) { tBroadcastDone = now(); break; }
    if ((now() - tActivate) / 1000 > TIMEOUT_S) break;
    await sleep(3000);
  }
  ok(tBroadcastDone !== null, `broadcast converged (${tBroadcastDone ? ((tBroadcastDone - tActivate) / 1000).toFixed(0) : "timeout"}s)`);
  console.log(`  cooldown ${COOLDOWN_S}s`);
  await sleep(COOLDOWN_S * 1000);
  await load.stop();
  // Let the trailing traffic and retries settle.
  await until(async () => {
    for (const a of apps) { const c = await counts(a); if (c.unpub > 0 || c.terminal < c.outbox) return null; }
    return true;
  }, "all apps converged", 600, 2000);
  await sleep(10000);

  // ── reconcile per app
  const fs = await fake("GET", "/_stats?detail=1");
  const probes = fs.probes; delete fs.probes;
  const perApp = {};
  for (const a of apps) {
    const c = await counts(a);
    const f = fs.apps?.[`fcm:${a.project}`] ?? {}, p = fs.apps?.[`apns:${a.topic}`] ?? {};
    const provider = { accepted: (f.accepted ?? 0) + (p.accepted ?? 0), distinct: (f.distinct_accepted ?? 0) + (p.distinct_accepted ?? 0),
      duplicate: (f.duplicate_accepted ?? 0) + (p.duplicate_accepted ?? 0), transient: (f.transient ?? 0) + (p.transient ?? 0),
      unregistered: (f.unregistered ?? 0) + (p.unregistered ?? 0), quota_429: (f.quota_429 ?? 0) + (p.quota_429 ?? 0) };
    const failedBy = Object.fromEntries((await ch(`SELECT failure_class, count() FROM message_log WHERE tenant_id='${a.tenantId}' AND app_id='${a.appId}' AND status='failed' GROUP BY 1 FORMAT TSV`)).split("\n").filter(Boolean).map((l) => l.split("\t")).map(([k, v]) => [k, Number(v)]));
    const dlq = Number(psql(`SELECT count(*) FROM send_dlq WHERE tenant_id='${a.tenantId}' AND app_id='${a.appId}'`));
    const invalidated = Number(psql(`SELECT count(*) FROM devices WHERE tenant_id='${a.tenantId}' AND app_id='${a.appId}' AND token_status='invalid'`));
    const deadAttempted = Number(psql(`SELECT count(*) FROM devices WHERE tenant_id='${a.tenantId}' AND app_id='${a.appId}' AND push_token LIKE '%dead'`));
    perApp[a.label] = { ...c, failed_by_class: failedBy, provider, dlq, invalidated, dead_devices: deadAttempted,
      loss: c.outbox - c.terminal, log_dupes: c.rows - c.terminal, sent_vs_provider: c.sent - provider.distinct };
  }
  const bigSpan = (() => { const f = fs.apps?.[`fcm:${big.project}`] ?? {}, p = fs.apps?.[`apns:${big.topic}`] ?? {};
    const first = Math.min(f.first_accepted_at ?? Infinity, p.first_accepted_at ?? Infinity), lastA = Math.max(f.last_accepted_at ?? 0, p.last_accepted_at ?? 0);
    return { first, last: lastA }; })();
  const inWindow = (t) => t >= tActivate && t <= (tBroadcastDone ?? Infinity);
  const lat = { during: {}, outside: {} };
  for (const [appKey, probeT0, lag] of probes) {
    const label = apps.find((a) => appKey === `fcm:${a.project}` || appKey === `apns:${a.topic}`)?.label ?? appKey;
    const bucket = inWindow(probeT0) ? lat.during : lat.outside;
    (bucket[label] ??= []).push(lag);
    (bucket.all ??= []).push(lag);
  }
  const latSummary = (b) => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, { n: v.length, p50_ms: pct(v, 0.5), p95_ms: pct(v, 0.95), p99_ms: pct(v, 0.99), max_ms: pct(v, 0.9999) }]));
  // GET /v1/messages/{id} for a sample of accepted transactional sends.
  const sample = load.tx.filter((x) => x.status === 202 && x.message_id).sort(() => Math.random() - 0.5).slice(0, 30);
  let lookupOk = 0;
  const lookupBad = [];
  for (const x of sample) {
    const app = apps.find((a) => a.label === x.app);
    const r = await req("GET", `/v1/messages/${x.message_id}`, { headers: { authorization: `Bearer ${app.serverKey}` } });
    const d = r.json?.deliveries ?? [];
    if (r.status === 200 && d.length >= 1 && d.every((y) => y.status === "sent")) lookupOk++;
    else lookupBad.push({ id: x.message_id, status: r.status, deliveries: d.map((y) => y.status) });
  }
  const txStatus = {};
  for (const x of load.tx) txStatus[x.status] = (txStatus[x.status] ?? 0) + 1;
  const result = {
    run: RUN, big_users: BIG_USERS, small_users: SMALL_USERS, seed_seconds: seedS,
    broadcast: { expected_audience: expectedAudience, expected_sends: expectedBlastSends, snapshot_seconds: snapshotS,
      total_seconds: tBroadcastDone ? (tBroadcastDone - tActivate) / 1000 : null,
      provider_span_seconds: (bigSpan.last - bigSpan.first) / 1000,
      sends_per_sec_avg: tBroadcastDone ? +(perApp.big.provider.distinct / ((tBroadcastDone - tActivate) / 1000)).toFixed(1) : null },
    transactional: { requests: load.tx.length, api_status: txStatus, api_p50_ms: pct(load.tx.map((x) => x.apiMs), 0.5), api_p99_ms: pct(load.tx.map((x) => x.apiMs), 0.99),
      accept_to_provider_during_broadcast: latSummary(lat.during), accept_to_provider_outside: latSummary(lat.outside),
      lookup_sample: { checked: sample.length, ok: lookupOk, bad: lookupBad.slice(0, 5) } },
    ingestion: { track_requests: load.ingest.track.length, token_requests: load.ingest.token.length, errors: load.ingest.errors, statuses: load.ingest.statuses,
      track_p50_ms: pct(load.ingest.track, 0.5), track_p99_ms: pct(load.ingest.track, 0.99), token_p99_ms: pct(load.ingest.token, 0.99) },
    per_app: perApp,
    provider: { max_in_flight_by: fs.max_in_flight_by, service_time_ms: fs.service_time_ms, quota_429: fs.quota_429, duplicate_accepted: fs.duplicate_accepted,
      dead_tokens_attempted: fs.dead_tokens_attempted, dead_tokens_attempted_more_than_once: fs.dead_tokens_attempted_more_than_once },
    timeline,
  };
  console.log("RESULT_JSON " + JSON.stringify(result));
  for (const a of apps) {
    const r = perApp[a.label];
    ok(r.loss === 0, `${a.label}: outbox ${r.outbox} == message_log terminal ${r.terminal} (loss ${r.loss})`);
    ok(r.log_dupes === 0, `${a.label}: message_log rows ${r.rows} == terminal ${r.terminal}`);
    ok(r.provider.duplicate === 0, `${a.label}: provider duplicate accepts ${r.provider.duplicate}`);
    ok(r.sent_vs_provider === 0, `${a.label}: sent ${r.sent} == provider distinct accepted ${r.provider.distinct}`);
    ok(r.dlq === 0, `${a.label}: DLQ ${r.dlq}`);
  }
  ok(perApp.big.provider.distinct + (perApp.big.failed_by_class.invalid_target ?? 0) >= expectedBlastSends, `big: blast sends cover the eligible audience devices (${expectedBlastSends})`);
  ok(fs.dead_tokens_attempted_more_than_once === 0, `dead tokens retried: ${fs.dead_tokens_attempted_more_than_once}`);
  ok(lookupOk === sample.length, `GET /v1/messages/{id}: ${lookupOk}/${sample.length} show the delivery`);
  console.log(`\nPRODUCTION MIX: ${process.exitCode ? "FAIL" : "PASS"}`);
};
main().catch((e) => { console.error(e.stack ?? e.message); process.exit(1); });
