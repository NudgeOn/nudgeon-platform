// Push provider simulation: the real journey → outbox → send.push → worker → FCM/APNs path at volume,
// against a fake provider reached through container DNS (see compose.yaml). No real FCM/APNs calls.
//
// Steps: signup tenant → push_fcm/push_apns credentials through the API (encrypted by the API with the
// stack's master key; the worker's verifier validates them against the fake) → push journey → N users with
// one device each (android/ios mix) → N journey_states due now → wait → reconcile
//   outbox == N, message_log terminal == N (sent + invalid_target), fake accepted == sent, 0 loss, 0 duplicates,
//   unregistered tokens invalidated in Postgres and attempted exactly once.
//
// Runs inside the compose network:  docker compose -p pushsim -f deploy/compose.yaml \
//   -f tests/ops/push-provider-sim/compose.yaml --profile runner run --rm runner
// Env: USERS SCENARIO LATENCY_MS FAIL_PCT UNREG_PCT IOS_PCT CONVERGE_TIMEOUT_S
import "./check-network.mjs";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";

const BASE = process.env.API_URL ?? "http://api:8080";
const CH = process.env.CLICKHOUSE_HTTP ?? "http://clickhouse:8123";
const CH_AUTH = process.env.CLICKHOUSE_AUTH ?? "nudgeon:nudgeon";
const PG = process.env.PG_URL ?? "postgres://nudgeon:nudgeon@postgres:5432/nudgeon";
const FAKE = process.env.FAKE_CONTROL ?? "http://fake-provider:9000";
const USERS = Number(process.env.USERS ?? 2000);
const SCENARIO = process.env.SCENARIO ?? "clean";
const LATENCY_MS = Number(process.env.LATENCY_MS ?? 0);
const FAIL_PCT = Number(process.env.FAIL_PCT ?? 0);
const UNREG_PCT = Number(process.env.UNREG_PCT ?? 0);
const IOS_PCT = Number(process.env.IOS_PCT ?? 40);
const LATENCY_PROFILE = process.env.LATENCY_PROFILE ?? "fixed"; // "published": p50 100 ms / p95 350 ms
const FCM_QUOTA_PER_MIN = Number(process.env.FCM_QUOTA_PER_MIN ?? 0);
const FCM_QUOTA_RETRY_AFTER = process.env.FCM_QUOTA_RETRY_AFTER ?? "window";
const WORKERS = Number(process.env.WORKERS ?? 1);
// The kill scenario SIGKILLs a worker mid-send from outside; provider duplicates are then expected
// (sent → killed before the Redis commit → resent after the lease) and reported, not failed.
const EXPECT_KILL = process.env.EXPECT_KILL === "1"; // informational: worker replicas running
const CONVERGE_TIMEOUT_S = Number(process.env.CONVERGE_TIMEOUT_S ?? 1800);
const RUN = randomUUID().slice(0, 8);

const psql = (sql) => execFileSync("psql", [PG, "-Atc", sql], { encoding: "utf8", maxBuffer: 256 << 20 }).trim();
// The shared Docker VM stalls now and then (worker logs show Redis read timeouts by IP); a runner
// network error is retried instead of failing the whole run. Only non-mutating calls are polled.
async function fetchRetry(url, init, tries = 8) {
  for (let i = 1; ; i++) {
    try { return await fetch(url, { ...init, signal: AbortSignal.timeout(30000) }); } catch (e) {
      if (i >= tries) throw e;
      console.log(`  (network error ${e.cause?.code ?? e.name} on ${init?.method ?? "GET"} ${new URL(url).pathname}; retry ${i})`);
      await new Promise((r) => setTimeout(r, 1000 * i));
    }
  }
}
async function req(method, path, { cookie, body } = {}) {
  const res = await (method === "GET" ? fetchRetry : fetch)(`${BASE}${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, json, setCookie: res.headers.get("set-cookie") };
}
async function ch(sql) {
  const res = await fetchRetry(`${CH}/?database=nudgeon`, { method: "POST", headers: { authorization: "Basic " + Buffer.from(CH_AUTH).toString("base64") }, body: sql });
  const text = await res.text();
  if (!res.ok) throw new Error(`CH ${res.status}: ${text}`);
  return text.trim();
}
async function fake(method, path, body) {
  const res = await fetchRetry(`${FAKE}${path}`, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  return res.json();
}
const checks = [];
function ok(cond, msg) {
  checks.push({ ok: !!cond, msg });
  console.log(cond ? "✓" : "✗", msg);
  if (!cond) process.exitCode = 1;
}
function must(cond, msg) { ok(cond, msg); if (!cond) throw new Error(msg); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, tries = 60, every = 1000) {
  for (let i = 0; i < tries; i++) { const v = await fn(); if (v) return v; await sleep(every); }
  throw new Error(`timeout: ${label}`);
}
const pct = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor((p / 100) * arr.length))] : null);

const main = async () => {
  if (!Number.isSafeInteger(USERS) || USERS < 1) throw Error("USERS must be a positive integer");
  console.log(`push-provider-sim run=${RUN} scenario=${SCENARIO} users=${USERS} latency=${LATENCY_PROFILE === "published" ? "published(p50 100/p95 350)" : LATENCY_MS + "ms"} quota=${FCM_QUOTA_PER_MIN || "off"}/min workers=${WORKERS} fail=${FAIL_PCT}% unreg=${UNREG_PCT}% ios=${IOS_PCT}%`);
  await fake("POST", "/_reset");
  await fake("POST", "/_control", { latency_ms: 0, fail_pct: 0, unreg_tokens: [] });

  // ── 1. tenant + credentials through the API (the API encrypts them; the worker verifier validates)
  const s = await req("POST", "/v1/auth/signup", { body: { email: `push-sim-${RUN}@example.com`, password: "password123", name: "push-sim", tenant_name: `push-sim-${RUN}` } });
  must(s.status === 201 || s.status === 200, `signup ${s.status}`);
  const cookie = s.setCookie.split(";")[0];
  const { app_id: appId, tenant_id: tenantId } = s.json;
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1", privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const projectId = `push-sim-${RUN}`;
  const fcm = await req("PUT", `/v1/apps/${appId}/credentials`, { cookie, body: { kind: "push_fcm", service_account: {
    type: "service_account", project_id: projectId, private_key_id: RUN, private_key: rsa.privateKey,
    client_email: `sim@${projectId}.iam.gserviceaccount.com`, client_id: "1",
    token_uri: "https://oauth2.googleapis.com/token", // the real default; resolved to the fake only inside the worker
  } } });
  must(fcm.status === 200 || fcm.status === 201, `push_fcm credential stored ${fcm.status}`);
  const apns = await req("PUT", `/v1/apps/${appId}/credentials`, { cookie, body: { kind: "push_apns", p8: ec.privateKey, key_id: "SIMKEY0001", team_id: "SIMTEAM001", bundle_id: "io.nudgeon.pushsim", environment: "production" } });
  must(apns.status === 200 || apns.status === 201, `push_apns credential stored ${apns.status}`);
  const creds = await until(async () => {
    const r = await req("GET", `/v1/apps/${appId}/credentials`, { cookie });
    const list = r.json?.credentials ?? [];
    const pending = ["push_fcm", "push_apns"].some((k) => { const c = list.find((x) => x.kind === k); return !c || c.status === "unverified"; });
    return pending ? null : list;
  }, "credentials verified", 90);
  for (const k of ["push_fcm", "push_apns"]) {
    const c = creds.find((x) => x.kind === k);
    must(c.status === "verified", `${k} verified by the worker against the fake (${c.status} ${c.status_detail ?? ""})`);
  }
  const pre = await fake("GET", "/_stats");
  must(pre.token_requests >= 1 && pre.validation_requests.fcm >= 1 && pre.validation_requests.apns >= 1,
    `redirection proven: fake saw OAuth token=${pre.token_requests}, FCM validate=${pre.validation_requests.fcm}, APNs probe=${pre.validation_requests.apns}`);

  // ── 2. push journey (transactional: quiet hours/consent caps not in play)
  const j = await req("POST", `/v1/apps/${appId}/journeys`, { cookie, body: { name: `push-sim ${RUN}`, definition: {
    entry: { type: "trigger", trigger_event: "push_sim_enter" },
    nodes: [{ type: "message", push: { title: `sim ${RUN}`, body: "hello {{external_id}}" } }],
    exit: {}, settings: { category: "transactional", reentry: "always" },
  } } });
  must(j.status === 201, `journey created ${j.status} ${j.status === 201 ? "" : JSON.stringify(j.json)}`);
  const journeyId = j.json.id;
  const act = await req("POST", `/v1/apps/${appId}/journeys/${journeyId}/activate`, { cookie, body: { revision: j.json.revision } });
  must(act.status === 200 || act.status === 201, `journey activated ${act.status}`);
  const version = Number(psql(`SELECT active_version FROM journeys WHERE id='${journeyId}' AND tenant_id='${tenantId}'`));

  // ── 3. N users, one device each. android token: "fcm-<run>-<i>"; ios token: 64 hex chars.
  psql(`INSERT INTO users (tenant_id, app_id, external_id, std_attrs, custom_attrs, subscriptions, status)
        SELECT '${tenantId}', '${appId}', 'u-' || i, '{}'::jsonb, '{}'::jsonb, '{"push":"opted_in"}'::jsonb, 'active'
          FROM generate_series(0, ${USERS} - 1) AS i`);
  psql(`INSERT INTO devices (tenant_id, app_id, user_id, platform, push_token, os_permission)
        SELECT tenant_id, app_id, id,
               CASE WHEN (substring(external_id from 3)::int % 100) < ${IOS_PCT} THEN 'ios'::device_platform ELSE 'android'::device_platform END,
               CASE WHEN (substring(external_id from 3)::int % 100) < ${IOS_PCT}
                    THEN md5('${RUN}-a-' || external_id) || md5('${RUN}-b-' || external_id)
                    ELSE 'fcm-${RUN}-' || external_id END,
               'granted'
          FROM users WHERE app_id = '${appId}' AND tenant_id = '${tenantId}'`);
  // Fresh bulk inserts have no planner statistics yet; production tables do. Without this the first
  // large run measured Postgres planning (1,000% CPU, 1,078 rows/s) instead of the pipeline.
  psql(`ANALYZE users; ANALYZE devices; ANALYZE journey_states; ANALYZE journey_outbox`);
  const platforms = Object.fromEntries(psql(`SELECT platform, count(*) FROM devices WHERE app_id='${appId}' AND tenant_id='${tenantId}' GROUP BY 1`).split("\n").map((l) => l.split("|")).map(([p, n]) => [p, Number(n)]));
  const unregN = Math.round((USERS * UNREG_PCT) / 100);
  const unregTokens = unregN ? psql(`SELECT push_token FROM devices WHERE app_id='${appId}' AND tenant_id='${tenantId}' ORDER BY md5(push_token) LIMIT ${unregN}`).split("\n") : [];
  await fake("POST", "/_reset");
  const ctl = await fake("POST", "/_control", { latency_ms: LATENCY_MS, fail_pct: FAIL_PCT, unreg_tokens: unregTokens,
    latency_profile: LATENCY_PROFILE, fcm_quota_per_min: FCM_QUOTA_PER_MIN, fcm_quota_retry_after: FCM_QUOTA_RETRY_AFTER });
  console.log(`  devices ${JSON.stringify(platforms)}; fake config ${JSON.stringify(ctl)}`);

  // Sender-only orchestration: announce readiness and wait for the outside script to stop the
  // channel workers (the gate) before any send is due.
  if (process.env.HOLD_BEFORE_FIRE === "1") {
    await fake("POST", "/_control", { gate: "ready" });
    console.log("  holding before fire (gate=ready)");
    await until(async () => (await fake("GET", "/_gate")).gate === "fire", "gate fire", 600);
  }
  // ── 4. fire: N journey states due now
  const t0 = Date.now();
  psql(`INSERT INTO journey_states (tenant_id, app_id, journey_id, journey_version, user_id, current_node, status, next_wake_at)
        SELECT '${tenantId}','${appId}','${journeyId}',${version},id,0,'active',now() FROM users WHERE app_id='${appId}' AND tenant_id='${tenantId}'`);

  // ── 5. converge: every message terminal in message_log, states completed, outbox published
  const where = `tenant_id='${tenantId}' AND app_id='${appId}'`;
  const timeline = [];
  let convergedAt = null;
  let lastLog = 0;
  for (;;) {
    const terminal = Number(await ch(`SELECT uniqExact(message_id) FROM message_log WHERE ${where} AND status IN ('sent','failed')`));
    const st = await fake("GET", "/_stats");
    const elapsed = (Date.now() - t0) / 1000;
    timeline.push({ t: Math.round(elapsed), terminal, accepted: st.accepted, attempts: st.attempts });
    if (Date.now() - lastLog > 10000) {
      lastLog = Date.now();
      console.log(`  t=${elapsed.toFixed(0)}s message_log terminal=${terminal}/${USERS} fake accepted=${st.accepted} attempts=${st.attempts} max_in_flight=${st.max_in_flight}`);
    }
    if (terminal >= USERS) {
      const left = psql(`SELECT count(*) FROM journey_states WHERE journey_id='${journeyId}' AND tenant_id='${tenantId}' AND status<>'completed'`);
      const unpub = psql(`SELECT count(*) FROM journey_outbox WHERE tenant_id='${tenantId}' AND published_at IS NULL`);
      if (left === "0" && unpub === "0") { convergedAt = Date.now(); break; }
    }
    if (elapsed > CONVERGE_TIMEOUT_S) break;
    await sleep(2000);
  }
  const convergeSeconds = convergedAt ? (convergedAt - t0) / 1000 : null;
  ok(convergedAt !== null, `converged within ${CONVERGE_TIMEOUT_S}s (${convergeSeconds ?? "timeout"}s)`);
  await sleep(10000); // late redeliveries / log flushes

  // ── 6. reconcile
  const fs = await fake("GET", "/_stats?detail=1");
  const msgs = fs.messages;
  delete fs.messages;
  const rows = (await ch(`SELECT message_id, status, failure_class, channel, provider_message_id FROM message_log WHERE ${where} FORMAT JSONEachRow`))
    .split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const sentRows = rows.filter((r) => r.status === "sent");
  const failedRows = rows.filter((r) => r.status === "failed");
  const sentIds = new Set(sentRows.map((r) => r.message_id));
  const failedIds = new Set(failedRows.map((r) => r.message_id));
  const failedByClass = {};
  for (const r of failedRows) failedByClass[r.failure_class] = (failedByClass[r.failure_class] ?? 0) + 1;
  const acceptedIds = new Set(Object.entries(msgs).filter(([, m]) => m.statuses.includes(200)).map(([id]) => id));
  const loggedNotAccepted = [...sentIds].filter((id) => !acceptedIds.has(id)).length; // loss: logged sent, provider never accepted
  const acceptedNotLogged = [...acceptedIds].filter((id) => !sentIds.has(id)).length; // delivered but no sent row
  const providerIdMismatch = sentRows.filter((r) => {
    const m = msgs[r.message_id];
    if (!m) return true;
    return m.p === "fcm" ? r.provider_message_id !== `projects/${projectId}/messages/${r.message_id}` : r.provider_message_id !== r.message_id;
  }).length;
  // Upstream stage rates: scheduler writes journey_outbox (created_at = its tx time), the relay
  // publishes to the stream (published_at). Seconds are relative to t0 on the same VM clock.
  const [obFirst, obLast, pubFirst, pubLast] = psql(`SELECT extract(epoch from min(created_at))*1000, extract(epoch from max(created_at))*1000,
      extract(epoch from min(published_at))*1000, extract(epoch from max(published_at))*1000
      FROM journey_outbox WHERE tenant_id='${tenantId}' AND stream='stream:send.push'`).split("|").map(Number);
  const stageRate = (a, b, n) => (b > a ? +(n / ((b - a) / 1000)).toFixed(1) : null);
  const outboxSends = Number(psql(`SELECT count(*) FROM journey_outbox WHERE tenant_id='${tenantId}' AND stream='stream:send.push'`));
  const unregSet = new Set(unregTokens);
  const unregMsgs = Object.values(msgs).filter((m) => unregSet.has(m.token));
  const unregAttempted = unregMsgs.length;
  const unregRetried = unregMsgs.filter((m) => m.statuses.length > 1).length;
  const invalidTokens = psql(`SELECT push_token FROM devices WHERE app_id='${appId}' AND tenant_id='${tenantId}' AND token_status='invalid'`).split("\n").filter(Boolean);
  const invalidNotExpected = invalidTokens.filter((t) => !unregSet.has(t)).length;
  const uninstalls = Number(await ch(`SELECT count() FROM app_uninstalls WHERE ${where}`).catch(() => "-1"));
  const transient = Object.entries(fs.by_status).filter(([k]) => / (429|503)$/.test(k)).reduce((a, [, n]) => a + n, 0);
  const dlqRows = Number(psql(`SELECT count(*) FROM send_dlq WHERE tenant_id='${tenantId}' AND app_id='${appId}'`));
  const credsAfter = (await req("GET", `/v1/apps/${appId}/credentials`, { cookie })).json?.credentials ?? [];
  // Provider-side lag from t0 and steady throughput.
  const acceptTimes = Object.values(msgs).flatMap((m) => m.acceptedAt).sort((a, b) => a - b);
  const lags = acceptTimes.map((t) => (t - t0) / 1000);
  // A laptop sleep freezes the Docker VM mid-run; the largest gap between provider accepts exposes it.
  let maxAcceptGap = 0;
  for (let i = 1; i < acceptTimes.length; i++) maxAcceptGap = Math.max(maxAcceptGap, acceptTimes[i] - acceptTimes[i - 1]);
  const span = fs.accepted_span_seconds;
  const perProvider = {};
  for (const p of ["fcm", "apns"]) {
    const t = Object.values(msgs).filter((m) => m.p === p).flatMap((m) => m.acceptedAt).sort((a, b) => a - b);
    const sec = t.length > 1 ? (t.at(-1) - t[0]) / 1000 : 0;
    const rate = sec > 0 ? t.length / sec : null;
    perProvider[p] = { accepted: t.length, span_seconds: +sec.toFixed(1), accepted_per_sec_while_active: rate && +rate.toFixed(1),
      peak_concurrent_requests: fs.max_in_flight_by?.[p],
      // Both providers share one sequential loop, so its rate while interleaved is a share of the loop.
      worker_processes_for_10k_per_sec_if_linear: rate && Math.ceil((10000 / (rate / WORKERS))) };
  }
  const loopRate = span > 0 ? fs.attempts / span : null;
  const result = {
    run: RUN, scenario: SCENARIO, users: USERS, platforms, latency_ms: LATENCY_MS, fail_pct: FAIL_PCT, unreg_pct: UNREG_PCT,
    converge_seconds: convergeSeconds,
    outbox_send_rows: outboxSends,
    message_log: { rows: rows.length, terminal_distinct: new Set([...sentIds, ...failedIds]).size, sent_rows: sentRows.length, sent_distinct: sentIds.size, failed_rows: failedRows.length, failed_by_class: failedByClass },
    provider: { ...fs, transient_responses: transient },
    reconcile: { logged_sent_not_accepted: loggedNotAccepted, accepted_not_logged: acceptedNotLogged, provider_id_mismatch: providerIdMismatch,
      unreg_tokens: unregTokens.length, unreg_attempted: unregAttempted, unreg_retried: unregRetried, devices_invalid: invalidTokens.length,
      devices_invalid_unexpected: invalidNotExpected, app_uninstalls: uninstalls },
    pipeline_stages: {
      scheduler_outbox_written_s: { first: +((obFirst - t0) / 1000).toFixed(2), last: +((obLast - t0) / 1000).toFixed(2) },
      relay_published_s: { first: +((pubFirst - t0) / 1000).toFixed(2), last: +((pubLast - t0) / 1000).toFixed(2) },
      scheduler_rows_per_sec: stageRate(obFirst, obLast, USERS),
      relay_rows_per_sec: stageRate(pubFirst, pubLast, USERS),
      provider_accepts_per_sec: span > 0 ? +(fs.accepted / span).toFixed(1) : null,
    },
    throughput: {
      accepted_per_sec_steady: span > 0 ? +(fs.accepted / span).toFixed(1) : null,
      attempts_per_sec_steady: span > 0 ? +(fs.attempts / span).toFixed(1) : null,
      terminal_per_sec_overall: convergeSeconds ? +(USERS / convergeSeconds).toFixed(1) : null,
      provider_accept_lag_from_t0_s: { p50: pct(lags, 50), p95: pct(lags, 95), max: lags.at(-1) ?? null },
      first_accept_after_t0_s: lags[0] ?? null,
      max_gap_between_accepts_s: +(maxAcceptGap / 1000).toFixed(2),
      workers: WORKERS,
      per_provider: perProvider,
      provider_requests_per_sec_per_worker: loopRate && +(loopRate / WORKERS).toFixed(1),
      worker_processes_for_10k_per_sec_if_linear: loopRate && Math.ceil(10000 / (loopRate / WORKERS)),
    },
    dlq_rows: dlqRows,
    credentials_after: credsAfter.filter((c) => c.kind.startsWith("push_")).map((c) => `${c.kind}:${c.status}`),
  };
  console.log(JSON.stringify(result, null, 2));

  const expectSent = USERS - unregTokens.length;
  ok(outboxSends === USERS, `outbox send.push rows ${outboxSends} == ${USERS}`);
  ok(result.message_log.terminal_distinct === USERS, `message_log terminal distinct ${result.message_log.terminal_distinct} == ${USERS} (0 loss)`);
  ok(rows.length === USERS, `message_log rows ${rows.length} == ${USERS} (no double log)`);
  ok(sentIds.size === expectSent && sentRows.length === expectSent, `sent ${sentRows.length} == ${expectSent}`);
  ok(fs.distinct_accepted_messages === expectSent, `provider accepted distinct ${fs.distinct_accepted_messages} == ${expectSent}`);
  if (EXPECT_KILL) console.log(`⚠ provider duplicate accepts after kill -9: ${fs.duplicate_accepted} (bounded by the in-flight window)`);
  else ok(fs.duplicate_accepted === 0, `provider duplicate accepts ${fs.duplicate_accepted} == 0 (a second 200 for one message_id)`);
  ok(loggedNotAccepted === 0 && acceptedNotLogged === 0, `message_log sent ⇔ provider accepted (missing ${loggedNotAccepted}/${acceptedNotLogged})`);
  ok(providerIdMismatch === 0, `provider_message_id matches provider response (${providerIdMismatch} mismatches)`);
  if (!EXPECT_KILL) ok(fs.attempts === fs.accepted + transient + unregAttempted, `provider attempts ${fs.attempts} == accepted ${fs.accepted} + transient ${transient} + unregistered ${unregAttempted}`);
  ok(failedRows.length === unregTokens.length && (failedByClass.invalid_target ?? 0) === unregTokens.length, `failed ${failedRows.length} == invalid_target ${failedByClass.invalid_target ?? 0} == unregistered ${unregTokens.length}`);
  ok(unregRetried === 0 && unregAttempted === unregTokens.length, `unregistered tokens attempted once each (${unregAttempted}, retried ${unregRetried})`);
  ok(invalidTokens.length === unregTokens.length && invalidNotExpected === 0, `devices token_status=invalid ${invalidTokens.length} == unregistered ${unregTokens.length} (unexpected ${invalidNotExpected})`);
  if (FAIL_PCT > 0) ok(fs.messages_with_retries > 0 && transient > 0, `transient ${transient} responses → ${fs.messages_with_retries} messages retried, all eventually accepted once`);
  ok(dlqRows === 0, `send_dlq rows ${dlqRows} == 0`);
  ok(fs.auth_rejected === 0, `provider auth rejections ${fs.auth_rejected} == 0`);
  ok(result.credentials_after.every((c) => c.endsWith(":verified")), `credentials still verified (${result.credentials_after.join(", ")})`);
  console.log(`\nPUSH PROVIDER SIM (${SCENARIO}): ${process.exitCode ? "FAIL" : "PASS"}`);
  console.log("RESULT_JSON " + JSON.stringify(result));
};

main().catch((e) => { console.error(e.stack ?? e.message); process.exit(1); });
