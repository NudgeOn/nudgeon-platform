// Fake FCM v1 / Google OAuth token / APNs provider for the push load simulation.
//
// TLS (HTTP/2 + HTTP/1.1 via ALPN) on :443 with a leaf signed by the run-time test CA (certgen.sh).
// The worker reaches it only because compose `extra_hosts` points the real provider hostnames here;
// production code is unchanged and still dials https://fcm.googleapis.com etc.
//
// Control/stats on plain HTTP :9000 (runner only, not exposed to the host):
//   POST /_control {latency_ms, fail_pct, unreg_tokens: [...]}   GET /_stats[?detail=1]   POST /_reset
// Env defaults: LATENCY_MS, FAIL_PCT.
import http from "node:http";
import http2 from "node:http2";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const cfg = {
  latency_ms: Number(process.env.LATENCY_MS ?? 0),
  fail_pct: Number(process.env.FAIL_PCT ?? 0), // % of send attempts answered 429/503 (alternating)
  unreg: new Set(), // tokens answered UNREGISTERED (FCM) / 410 Unregistered or 400 BadDeviceToken (APNs)
  // "published" = log-normal latency calibrated to FCM's public SLO: p50 100 ms, p95 350 ms.
  latency_profile: process.env.LATENCY_PROFILE ?? "fixed",
  // FCM per-project quota per minute window (0 = off). Real default 600,000/min; scale down for tests.
  fcm_quota_per_min: Number(process.env.FCM_QUOTA_PER_MIN ?? 0),
  fcm_quota_retry_after: process.env.FCM_QUOTA_RETRY_AFTER ?? "window", // "window" | "none" | seconds
};
// Mixed-workload mode (mix.mjs): per-app tallies instead of per-attempt history (1M+ messages).
cfg.light = false;
cfg.unreg_suffix = ""; // tokens ending with this are unregistered (in addition to cfg.unreg)
cfg.quota_by_project = {}; // FCM project id -> per-minute quota (overrides fcm_quota_per_min)
const quotas = new Map(); // project -> {window, used}
// APNs advertises SETTINGS_MAX_CONCURRENT_STREAMS; the peak the worker actually uses is recorded.
const MAX_STREAMS = Number(process.env.MAX_CONCURRENT_STREAMS ?? 1000);
const LN_MU = Math.log(100), LN_SIGMA = Math.log(3.5) / 1.6449; // exp(mu + 1.645 sigma) = 350
function latency() {
  if (cfg.latency_profile !== "published") return cfg.latency_ms;
  const u1 = Math.random() || 1e-12, u2 = Math.random();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.exp(LN_MU + LN_SIGMA * z);
}
let quota = { window: 0, used: 0 };
function overQuota(project) {
  const limit = cfg.quota_by_project[project] ?? cfg.fcm_quota_per_min;
  if (!(limit > 0)) return null;
  const now = Date.now(), w = Math.floor(now / 60000);
  let q = cfg.quota_by_project[project] !== undefined ? quotas.get(project) : quota;
  if (!q || w !== q.window) {
    q = { window: w, used: 0 };
    if (cfg.quota_by_project[project] !== undefined) quotas.set(project, q); else quota = q;
  }
  if (++q.used <= limit) return null;
  const toNext = Math.ceil(((w + 1) * 60000 - now) / 1000);
  const ra = cfg.fcm_quota_retry_after;
  return ra === "none" ? {} : { "retry-after": String(ra === "window" ? toNext : Number(ra)) };
}

// Issued OAuth access tokens survive /_reset: the worker caches its token for an hour.
const accessTokens = new Set();
let st;
function reset() {
  st = {
    started_at: Date.now(),
    token_requests: 0,
    validation_requests: { fcm: 0, apns: 0 },
    attempts: 0, // send attempts (excludes credential validation)
    by_status: {}, // "fcm 200" -> n
    protocols: {}, // "2.0" / "1.1" -> n
    auth_rejected: 0,
    in_flight: 0,
    max_in_flight: 0,
    in_flight_by: { fcm: 0, apns: 0 },
    max_in_flight_by: { fcm: 0, apns: 0 }, // peak concurrent send requests (= h2 streams) per provider
    sessions: 0,
    latencies: [], // injected service time per send attempt (ms)
    quota_429: 0,
    apps: {}, // light mode: app key -> counters
    seen: new Map(), // light mode: message_id -> accepted count
    probes: [], // [appKey, t0, lagMs] for messages carrying data.probe
    deadAttempted: new Map(), // light mode: token -> attempts
    accepted: 0,
    first_accepted_at: null,
    last_accepted_at: null,
    failCounter: 0,
    perMessage: new Map(), // message_id -> {p, token, statuses: [code...], acceptedAt: [ms...]}
  };
}
reset();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bump = (o, k) => { o[k] = (o[k] ?? 0) + 1; };
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
function send(res, code, body, headers = {}) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json", ...headers });
  res.end(payload);
}
function appTally(appKey) {
  return (st.apps[appKey] ??= { attempts: 0, accepted: 0, distinct_accepted: 0, duplicate_accepted: 0, transient: 0, unregistered: 0, quota_429: 0, first_accepted_at: null, last_accepted_at: null });
}
function recordLight(platform, appKey, messageId, token, code, probe) {
  bump(st.by_status, `${platform} ${code}`);
  const a = appTally(appKey);
  a.attempts++;
  if (code === 200) {
    const now = Date.now();
    st.accepted++;
    a.accepted++;
    a.first_accepted_at ??= now;
    a.last_accepted_at = now;
    st.first_accepted_at ??= now;
    st.last_accepted_at = now;
    const n = (st.seen.get(messageId) ?? 0) + 1;
    st.seen.set(messageId, n);
    if (n === 1) {
      a.distinct_accepted++;
      if (probe) st.probes.push([appKey, probe, now - probe, messageId]);
    } else a.duplicate_accepted++;
  } else if (code === 429 || code === 503) a.transient++;
  else if (code === 404 || code === 410 || code === 400) {
    a.unregistered++;
    st.deadAttempted.set(token, (st.deadAttempted.get(token) ?? 0) + 1);
  }
}
const isUnreg = (token) => cfg.unreg.has(token) || (cfg.unreg_suffix !== "" && token.endsWith(cfg.unreg_suffix));
function probeOf(dataJSON) {
  try {
    const d = typeof dataJSON === "string" ? JSON.parse(dataJSON) : dataJSON;
    return d && d.probe_t0 ? Number(d.probe_t0) : 0;
  } catch { return 0; }
}
function record(platform, messageId, token, code, appKey = "", probe = 0) {
  if (cfg.light) return recordLight(platform, appKey, messageId, token, code, probe);
  bump(st.by_status, `${platform} ${code}`);
  let m = st.perMessage.get(messageId);
  if (!m) { m = { p: platform, token, statuses: [], at: [], acceptedAt: [] }; st.perMessage.set(messageId, m); }
  m.statuses.push(code);
  m.at.push(Date.now());
  if (code === 200) {
    const now = Date.now();
    m.acceptedAt.push(now);
    st.accepted++;
    st.first_accepted_at ??= now;
    st.last_accepted_at = now;
  }
}
// Transient failure injection. Deterministic spread: every (100/fail_pct)-th attempt fails,
// alternating 429 and 503, so a 5% run fails exactly ~5% of attempts (including retries).
function injectTransient() {
  if (cfg.fail_pct <= 0) return 0;
  st.failCounter += cfg.fail_pct;
  if (st.failCounter >= 100) {
    st.failCounter -= 100;
    st.flip = !st.flip;
    return st.flip ? 429 : 503;
  }
  return 0;
}

async function serviceTime(p) {
  st.in_flight_by[p]++;
  st.max_in_flight_by[p] = Math.max(st.max_in_flight_by[p], st.in_flight_by[p]);
  const ms = latency();
  if (st.latencies.length < 200000) st.latencies.push(ms);
  try { if (ms > 0) await sleep(ms); } finally { st.in_flight_by[p]--; }
}

async function handleToken(req, res) {
  const body = new URLSearchParams(await readBody(req));
  const assertion = body.get("assertion") ?? "";
  if (body.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer" || assertion.split(".").length !== 3) {
    return send(res, 400, { error: "invalid_grant" });
  }
  st.token_requests++;
  const tok = `fake-access-${randomUUID()}`;
  accessTokens.add(tok);
  send(res, 200, { access_token: tok, expires_in: 3600, token_type: "Bearer" });
}

async function handleFCM(req, res, projectId) {
  const auth = req.headers.authorization ?? "";
  const body = JSON.parse((await readBody(req)) || "{}");
  if (!accessTokens.has(auth.replace(/^Bearer /, ""))) {
    st.auth_rejected++;
    return send(res, 401, { error: { code: 401, status: "UNAUTHENTICATED", message: "bad token" } });
  }
  const msg = body.message ?? {};
  if (body.validate_only) {
    st.validation_requests.fcm++;
    return send(res, 200, { name: `projects/${projectId}/messages/validate` });
  }
  const messageId = msg.data?.message_id ?? `no-id-${randomUUID()}`;
  const token = msg.token ?? "";
  st.attempts++;
  await serviceTime("fcm");
  const probe = probeOf(msg.data?.data);
  const app = `fcm:${projectId}`;
  const q = overQuota(projectId);
  if (q) {
    st.quota_429++;
    if (cfg.light) appTally(app).quota_429++;
    record("fcm", messageId, token, 429, app, probe);
    return send(res, 429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded for quota metric 'Send messages' (simulated)",
      details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "QUOTA_EXCEEDED" }] } }, q);
  }
  if (isUnreg(token)) {
    record("fcm", messageId, token, 404, app, probe);
    return send(res, 404, { error: { code: 404, status: "NOT_FOUND", message: "Requested entity was not found.",
      details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "UNREGISTERED" }] } });
  }
  const fail = injectTransient();
  if (fail === 429) {
    record("fcm", messageId, token, 429, app, probe);
    return send(res, 429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded",
      details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "QUOTA_EXCEEDED" }] } }, { "retry-after": "1" });
  }
  if (fail === 503) {
    record("fcm", messageId, token, 503, app, probe);
    return send(res, 503, { error: { code: 503, status: "UNAVAILABLE", message: "The service is currently unavailable." } });
  }
  record("fcm", messageId, token, 200, app, probe);
  send(res, 200, { name: `projects/${projectId}/messages/${messageId}` });
}

async function handleAPNs(req, res, token) {
  const auth = req.headers.authorization ?? "";
  const body = JSON.parse((await readBody(req)) || "{}");
  if (!/^bearer [\w-]+\.[\w-]+\.[\w-]+$/i.test(auth) || !req.headers["apns-topic"]) {
    st.auth_rejected++;
    return send(res, 403, { reason: "MissingProviderToken" });
  }
  if (/^0+$/.test(token)) { // credential validation probe (push_plugin.go ValidateCredentials)
    st.validation_requests.apns++;
    return send(res, 400, { reason: "BadDeviceToken" });
  }
  const messageId = body.nudgeon?.message_id ?? req.headers["apns-id"] ?? `no-id-${randomUUID()}`;
  st.attempts++;
  await serviceTime("apns");
  const app = `apns:${req.headers["apns-topic"]}`;
  const probe = probeOf(body.nudgeon?.data);
  if (isUnreg(token)) {
    // Split by last hex digit so both APNs invalid-token shapes are exercised.
    const gone = parseInt(token.slice(-1), 16) % 2 === 0;
    record("apns", messageId, token, gone ? 410 : 400, app, probe);
    return gone ? send(res, 410, { reason: "Unregistered", timestamp: Date.now() }) : send(res, 400, { reason: "BadDeviceToken" });
  }
  const fail = injectTransient();
  if (fail === 429) { record("apns", messageId, token, 429, app, probe); return send(res, 429, { reason: "TooManyRequests" }); }
  if (fail === 503) { record("apns", messageId, token, 503, app, probe); return send(res, 503, { reason: "ServiceUnavailable" }); }
  record("apns", messageId, token, 200, app, probe);
  res.writeHead(200, { "apns-id": req.headers["apns-id"] ?? randomUUID() });
  res.end();
}

async function onRequest(req, res) {
  st.in_flight++;
  st.max_in_flight = Math.max(st.max_in_flight, st.in_flight);
  bump(st.protocols, req.httpVersion);
  try {
    const host = String(req.headers[":authority"] ?? req.headers.host ?? "").split(":")[0];
    const path = req.url.split("?")[0];
    let m;
    if (req.method === "POST" && host === "oauth2.googleapis.com" && path === "/token") return await handleToken(req, res);
    if (req.method === "POST" && host === "fcm.googleapis.com" && (m = path.match(/^\/v1\/projects\/([^/]+)\/messages:send$/))) return await handleFCM(req, res, m[1]);
    if (req.method === "POST" && /^api(\.sandbox)?\.push\.apple\.com$/.test(host) && (m = path.match(/^\/3\/device\/([^/]+)$/))) return await handleAPNs(req, res, m[1]);
    bump(st.by_status, `unknown ${host}${path}`);
    send(res, 404, { error: "not a simulated endpoint" });
  } catch (e) {
    send(res, 500, { error: String(e) });
  } finally {
    st.in_flight--;
  }
}

function stats(detail) {
  let distinctAccepted = 0, dupAccepted = 0, retried = 0, maxAttempts = 0;
  const attemptsHist = {};
  const tokens = new Set();
  for (const m of st.perMessage.values()) {
    const ok = m.statuses.filter((s) => s === 200).length;
    if (ok > 0) { distinctAccepted++; tokens.add(m.token); }
    if (ok > 1) dupAccepted += ok - 1;
    if (m.statuses.length > 1) retried++;
    maxAttempts = Math.max(maxAttempts, m.statuses.length);
    bump(attemptsHist, m.statuses.length);
  }
  // Gap between a 429/503 answer and the next attempt of the same message: shows whether
  // Retry-After is honoured and what the worker does without it.
  const gaps = {};
  for (const m of st.perMessage.values()) {
    for (let i = 0; i + 1 < m.statuses.length; i++) {
      const code = m.statuses[i];
      if (code === 429 || code === 503) (gaps[`${m.p} ${code}`] ??= []).push((m.at[i + 1] - m.at[i]) / 1000);
    }
  }
  const q = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(2); };
  const gapSummary = Object.fromEntries(Object.entries(gaps).filter(([, a]) => a.length).map(([k, a]) => [k, { n: a.length, min: q(a, 0), p50: q(a, 0.5), max: q(a, 0.9999) }]));
  const span = st.first_accepted_at && st.last_accepted_at ? (st.last_accepted_at - st.first_accepted_at) / 1000 : 0;
  const out = {
    config: { latency_ms: cfg.latency_ms, fail_pct: cfg.fail_pct, unreg_tokens: cfg.unreg.size },
    token_requests: st.token_requests, validation_requests: st.validation_requests,
    attempts: st.attempts, by_status: st.by_status, protocols: st.protocols, auth_rejected: st.auth_rejected,
    max_in_flight: st.max_in_flight, max_in_flight_by: st.max_in_flight_by, h2_sessions: st.sessions,
    advertised_max_concurrent_streams: MAX_STREAMS,
    service_time_ms: { p50: q(st.latencies, 0.5), p95: q(st.latencies, 0.95), p99: q(st.latencies, 0.99) },
    quota_429: st.quota_429, retry_gap_seconds: gapSummary,
    config_full: { latency_profile: cfg.latency_profile, fcm_quota_per_min: cfg.fcm_quota_per_min, fcm_quota_retry_after: cfg.fcm_quota_retry_after },
    accepted: st.accepted, distinct_messages: st.perMessage.size, distinct_accepted_messages: distinctAccepted,
    distinct_accepted_tokens: tokens.size, duplicate_accepted: dupAccepted,
    messages_with_retries: retried, max_attempts_per_message: maxAttempts, attempts_histogram: attemptsHist,
    first_accepted_at: st.first_accepted_at, last_accepted_at: st.last_accepted_at, accepted_span_seconds: span,
  };
  if (cfg.light) {
    out.apps = st.apps;
    let deadRetried = 0;
    for (const n of st.deadAttempted.values()) if (n > 1) deadRetried++;
    out.dead_tokens_attempted = st.deadAttempted.size;
    out.dead_tokens_attempted_more_than_once = deadRetried;
    out.distinct_accepted_messages = st.seen.size;
    let dups = 0;
    for (const n of st.seen.values()) if (n > 1) dups += n - 1;
    out.duplicate_accepted = dups;
    if (detail) out.probes = st.probes;
  }
  if (detail && !cfg.light) out.messages = Object.fromEntries([...st.perMessage].map(([id, m]) => [id, { p: m.p, token: m.token, statuses: m.statuses, at: m.at, acceptedAt: m.acceptedAt }]));
  return out;
}

const tls = { key: readFileSync("/certs/server.key"), cert: readFileSync("/certs/server.pem"), allowHTTP1: true,
  settings: { maxConcurrentStreams: MAX_STREAMS } };
const server = http2.createSecureServer(tls, onRequest);
server.on("session", () => { st.sessions++; });
server.on("sessionError", () => {});
server.listen(443, () => console.log("fake-provider: TLS :443 (h2, http/1.1)"));

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (req.method === "GET" && url.pathname === "/_gate") return send(res, 200, { gate: cfg.gate ?? "" });
  if (req.method === "GET" && url.pathname === "/_stats") return send(res, 200, stats(url.searchParams.get("detail") === "1"));
  if (req.method === "POST" && url.pathname === "/_reset") { reset(); return send(res, 200, { ok: true }); }
  if (req.method === "POST" && url.pathname === "/_control") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.latency_ms !== undefined) cfg.latency_ms = Number(b.latency_ms);
    if (b.fail_pct !== undefined) cfg.fail_pct = Number(b.fail_pct);
    if (b.unreg_tokens !== undefined) cfg.unreg = new Set(b.unreg_tokens);
    if (b.latency_profile !== undefined) cfg.latency_profile = b.latency_profile;
    if (b.fcm_quota_per_min !== undefined) cfg.fcm_quota_per_min = Number(b.fcm_quota_per_min);
    if (b.fcm_quota_retry_after !== undefined) cfg.fcm_quota_retry_after = String(b.fcm_quota_retry_after);
    if (b.gate !== undefined) cfg.gate = String(b.gate);
    if (b.light !== undefined) cfg.light = !!b.light;
    if (b.unreg_suffix !== undefined) cfg.unreg_suffix = String(b.unreg_suffix);
    if (b.quota_by_project !== undefined) cfg.quota_by_project = b.quota_by_project; // runner/orchestrator handshake (sender-only runs)
    return send(res, 200, { latency_ms: cfg.latency_ms, fail_pct: cfg.fail_pct, unreg_tokens: cfg.unreg.size, latency_profile: cfg.latency_profile,
      fcm_quota_per_min: cfg.fcm_quota_per_min, fcm_quota_retry_after: cfg.fcm_quota_retry_after, max_concurrent_streams: MAX_STREAMS });
  }
  send(res, 404, { error: "unknown control path" });
}).listen(9000, () => console.log("fake-provider: control :9000"));
