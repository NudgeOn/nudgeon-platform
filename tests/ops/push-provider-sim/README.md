# Push provider simulation — the real push send path at volume, without FCM/APNs

```sh
openssl rand -base64 32 | sed 's/^/NUDGEON_MASTER_KEY=/' > /tmp/pushsim.env   # any test key
dc() { docker compose -p pushsim --env-file /tmp/pushsim.env -f deploy/compose.yaml \
         -f tests/ops/push-provider-sim/compose.yaml --profile full --profile app "$@"; }
dc build worker api certgen
dc up -d --no-build --wait postgres clickhouse redis migrator api worker fake-provider
dc --profile runner run --rm --no-deps runner                                   # clean, 2,000 users
USERS=1000 IOS_PCT=0   LATENCY_PROFILE=published dc --profile runner run --rm --no-deps runner
USERS=1500 LATENCY_MS=100 dc --profile runner run --rm --no-deps runner
USERS=2000 FAIL_PCT=5     dc --profile runner run --rm --no-deps runner
USERS=2000 UNREG_PCT=5    dc --profile runner run --rm --no-deps runner
USERS=600 IOS_PCT=0 FCM_QUOTA_PER_MIN=200 FCM_QUOTA_RETRY_AFTER=window dc --profile runner run --rm --no-deps runner
dc down -v
```

Runner env: `USERS`, `IOS_PCT` (share of iOS devices, default 40), `LATENCY_MS` (fixed provider service
time) or `LATENCY_PROFILE=published`, `FAIL_PCT` (429/503 share of attempts), `UNREG_PCT`,
`FCM_QUOTA_PER_MIN` + `FCM_QUOTA_RETRY_AFTER` (`window` = seconds to the next minute, `none`, or N),
`WORKERS` (informational, if you `--scale worker=N`), `CONVERGE_TIMEOUT_S`.
Nothing binds a host port; everything, including the runner, lives on the `10.213.88.0/24` project network.

## How the redirection works (no production switch)

The worker still dials `https://fcm.googleapis.com/v1/projects/<id>/messages:send`,
`https://oauth2.googleapis.com/token` (the `token_uri` of the service-account JSON — the same value
Google issues) and `https://api.push.apple.com/3/device/<token>`. Only the test overlay changes:

- Every runtime service uses the same internal Docker network, including additional worker replicas. The network has no external route. A missing provider mapping fails locally. Certificate setup and both workload runners check the kernel routing tables before starting. A routable default gateway stops the simulation before it creates credentials.
- `extra_hosts` on the worker and split scheduler maps those names to the fake (`10.213.88.250`).
- `certgen` creates a throwaway CA + leaf for those names at run time (volume `sim-certs`, removed by
  `down -v`). The worker image is distroless/static Go, so `SSL_CERT_FILE=/certs/bundle.pem`
  (system roots + test CA) is all it takes — Go's `crypto/x509` reads it on Linux.
- Credentials go through the real API (`PUT /v1/apps/:id/credentials`, encrypted by the API with the
  stack's master key) and are verified by the worker's real verifier against the fake. The runner
  aborts unless the fake saw the OAuth token request, the FCM `validate_only` call and the APNs probe.
- Postgres/ClickHouse/Redis/API names are also pinned in `/etc/hosts`: on a loaded Docker Desktop VM
  the embedded DNS timed out intermittently and stalled the worker for minutes.

Sends go through the real pipeline: journey (push message node) → `journey_states` due now →
scheduler → `journey_outbox` → relay → `stream:send.push` → `SendLoop`/`PushWorker` → fake provider →
ClickHouse `message_log`. (The direct `POST /v1/messages/push` API is not used; the journey path is the
volume path and is what `send-chaos` uses for email.)

Set `JOURNEY_TICK_CONCURRENCY` (default 16) to tune scheduler parallelism. Push retries with delays of at most two seconds run in-process up to `SEND_PUSH_INPROCESS_RETRIES` times (default 2). Retries share the same worker-local provider pause and rate limit as new requests.

Use the `split` profile with `WORKER_ROLE=channel` and the separate `scheduler` service to measure the sender on a pre-filled stream. For the multi-app workload, run `dc --profile runner run --rm --no-deps runner node /sim/mix.mjs` against an isolated test stack. Size the run with `BIG_USERS`, `SMALL_USERS`, and `TX_RPS`.

## Fake provider (`fake-provider.mjs`, Node, no npm deps)

TLS on :443, HTTP/2 + HTTP/1.1 via ALPN, `SETTINGS_MAX_CONCURRENT_STREAMS=1000` (`MAX_CONCURRENT_STREAMS`).

- `POST oauth2.googleapis.com/token` — checks the JWT-bearer grant, issues an access token.
- `POST fcm.googleapis.com/v1/projects/*/messages:send` — rejects unknown bearer tokens (401),
  `validate_only` → 200 (not counted as a send), `UNREGISTERED` (404) for listed tokens, 429
  `RESOURCE_EXHAUSTED` (`retry-after: 1`) / 503 `UNAVAILABLE` for `fail_pct`, optional per-minute quota
  (429 with `retry-after` to the next window, or none), else 200 `projects/<p>/messages/<message_id>`.
- `POST api.push.apple.com/3/device/<token>` — requires an ES256-shaped bearer + `apns-topic`;
  all-zero token → 400 `BadDeviceToken` (the verifier probe); listed tokens → 410 `Unregistered` or
  400 `BadDeviceToken` (split by last hex digit); 429 `TooManyRequests` / 503 `ServiceUnavailable`;
  else 200 echoing `apns-id`.
- Latency: fixed, or `published` = log-normal with p50 100 ms / p95 350 ms (FCM's public HTTP v1 SLO
  is 95% under 350 ms).
- Records every attempt per `message_id` (status + timestamp), peak concurrent in-flight requests per
  provider (= HTTP/2 streams in use), protocol, retry gaps.

## What the runner asserts

- outbox `stream:send.push` rows == N; `message_log` terminal distinct message_id == rows == N (0 loss,
  no double log);
- sent == N − unregistered; provider distinct accepted == sent; `message_log` sent ⇔ provider accepted
  (both directions); `provider_message_id` equals what the fake returned;
- **duplicates**: a duplicate is a *second 200* for the same `message_id`. A retry is an attempt that
  follows a 429/503 for that message. `attempts == accepted + transient + unregistered` proves every
  extra attempt is explained by an injected failure;
- unregistered: exactly those devices become `token_status='invalid'`, each attempted once, failed rows
  are `invalid_target`; credentials stay `verified`.

## What it proves / does not prove

Proves: the worker's FCM/APNs request shape, auth flow, error classification, retry/DLQ state
machine, token invalidation and logging hold at volume against provider-shaped responses, and how
throughput depends on provider latency.

Does not prove: real provider quotas and throttling behaviour, real Apple/Google TLS/HTTP-2 edge
cases (GOAWAY, stream-limit changes mid-connection, connection resets), credential validity, or device
delivery/display. The fake's latency model is a calibration to a published SLO, not a measurement.

## Results (2026-11-30, local Docker Desktop, 1 worker `--role=all`)

See the bottom of this file (filled in from `RESULT_JSON` lines).
