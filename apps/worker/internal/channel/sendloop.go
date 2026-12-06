package channel

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"

	"github.com/nudgeon/nudgeon-platform/apps/worker/internal/clock"
	"github.com/nudgeon/nudgeon-platform/apps/worker/internal/metrics"
	libqueue "github.com/nudgeon/nudgeon-platform/packages/libqueue-go"
)

// sendloop — 발송 워커의 공통 골격(멱등·리스·백오프·DLQ·message_log 플러시).
//
// 원래 Worker(push)와 EmailWorker가 이 프로토콜을 250줄씩 따로 들고 있었다. 세 번째 복사를
// 만들지 않으려고 여기로 추출했고, 채널별 차이는 SendHandler로 받는다.
//
// 이관 현황: send.message(알림톡)·send.email·send.push 모두 이 루프를 쓴다. push는
// FCM/APNs 실단말 수신(M-1, 2026-09-07)이 확인된 뒤 마지막으로 옮겼다(PushWorker).

// SendOutcome — 한 건의 처리 결과. Row·OnTerminal·DLQ가 공유한다.
type SendOutcome struct {
	MessageID     string
	FailureID     string // DLQ cycle ID, stable through persistence retries.
	Status        string // sent | failed | duplicate
	FailureClass  string
	FailureDetail string
	ProviderID    string
	Attempts      int
	At            time.Time
}

// SendHandler — 채널별로 다른 부분만 구현한다.
type SendHandler[J any] interface {
	// KeyPrefix — Redis 멱등 키 네임스페이스. 채널마다 달라야 한다 (예: "send:message").
	KeyPrefix() string
	// Parse — envelope payload를 job으로. ok=false면 재처리해도 무의미하므로 ACK 후 버린다.
	Parse(env *libqueue.Envelope) (job J, idemKey, messageID string, ok bool)
	// Resolve — 발송 전 준비(크리덴셜 복호화 등). found=false면 credential_missing으로 종결한다.
	Resolve(ctx context.Context, env *libqueue.Envelope, job J) (creds Credentials, found bool, err error)
	// Send — 실제 발송. 반환 providerID는 공급자 식별자(콜백 조인 키).
	Send(ctx context.Context, env *libqueue.Envelope, job J, creds Credentials) (providerID string, err error)
	// Classify — 오류 → 재시도 정책 근거.
	Classify(err error) FailureClass
	// OnTerminal — 종결 시 부수효과. 토큰 invalid 반영, 크리덴셜 error 전환,
	// message.lifecycle 발행 등이 여기로 들어온다. duplicate 재기록에도 호출되지 않는다.
	OnTerminal(ctx context.Context, env *libqueue.Envelope, job J, out SendOutcome)
	// Row — message_log 행 16개 값. nil이면 기록하지 않는다.
	Row(env *libqueue.Envelope, job J, out SendOutcome) []any
	// DLQ returns nil only after durable persistence (including same-cycle retry).
	// An unconfigured/no-op implementation must return an error, never success.
	DLQ(ctx context.Context, env *libqueue.Envelope, job J, out SendOutcome) error
}

// SendThrottler — optional SendHandler extension. A handler that names a provider bucket for a job
// gets per-bucket pacing (token bucket) and provider-wide pauses learned from 429/503 Retry-After.
type SendThrottler[J any] interface {
	// ThrottleKey — the provider bucket, e.g. "<app_id>|push_fcm". "" opts the job out.
	ThrottleKey(env *libqueue.Envelope, job J) string
	// PauseFor — how long the whole bucket stops after err (0 = only this message backs off).
	PauseFor(job J, err error) time.Duration
}

// maxThrottleWait — longest a send waits in-process for a token. A longer wait defers the message
// (retryat + reclaim) instead, so one batch never outlives the reclaim window (sendReclaim).
const maxThrottleWait = 2 * time.Second

// SendLoop — SendHandler를 감싸 스트림을 소비한다.
type SendLoop[J any] struct {
	name        string
	handler     SendHandler[J]
	queue       *libqueue.Consumer
	rdb         redis.Cmdable
	ch          driver.Conn
	clk         clock.Clock
	logger      *slog.Logger
	lastReclaim time.Time
	settings    SendLoopSettings
	throttle    *throttle
}

func NewSendLoop[J any](name string, h SendHandler[J], queue *libqueue.Consumer, rdb redis.Cmdable,
	ch driver.Conn, clk clock.Clock, logger *slog.Logger) *SendLoop[J] {
	return &SendLoop[J]{name: name, handler: h, queue: queue, rdb: rdb, ch: ch, clk: clk, logger: logger,
		settings: DefaultSendLoopSettings()}
}

// Configure sets concurrency, fetch size, pacing and drain. Call before Run.
func (l *SendLoop[J]) Configure(s SendLoopSettings) *SendLoop[J] {
	s = s.normalized()
	l.settings = s
	if _, ok := any(l.handler).(SendThrottler[J]); ok {
		l.throttle = newThrottle(s.RatePerSec, l.clk.Now)
	}
	return l
}

func (l *SendLoop[J]) Run(ctx context.Context) error {
	if err := l.queue.EnsureGroup(ctx); err != nil {
		return err
	}
	s := l.settings
	l.logger.Info(l.name+" 워커 시작", "concurrency", s.Concurrency, "fetch", s.Fetch,
		"rate_per_sec", s.RatePerSec, "drain", s.Drain.String())
	// Batches run on a context that outlives shutdown by s.Drain: in-flight provider requests get
	// their answers and are logged/ACKed instead of being cut off (they would be resent later).
	work, stopWork := context.WithCancel(context.WithoutCancel(ctx))
	defer stopWork()
	stopDrain := context.AfterFunc(ctx, func() { time.AfterFunc(s.Drain, stopWork) })
	defer stopDrain()
	if s.Concurrency > 1 {
		return l.runStream(ctx, work)
	}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
		msgs, err := l.queue.Fetch(ctx, int64(s.Fetch), sendBlock)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			l.logger.Error("fetch 실패", "err", err)
			time.Sleep(time.Second)
			continue
		}
		if l.clk.Now().Sub(l.lastReclaim) > reclaimPeriod {
			l.lastReclaim = l.clk.Now()
			if reclaimed, rerr := l.queue.Reclaim(ctx, sendReclaim, int64(s.Fetch)); rerr == nil && len(reclaimed) > 0 {
				msgs = append(msgs, reclaimed...)
			}
		}
		if len(msgs) == 0 {
			continue
		}
		if err := processSendBatch(work, msgs, l.handleOne, l.flushLog, l.queue.Ack); err != nil {
			l.logger.Error("발송 배치 완료 실패 — 재시도", "err", err, "worker", l.name)
			time.Sleep(time.Second)
		}
	}
}

// runStream — Concurrency > 1: continuous in-flight window (send_stream.go).
func (l *SendLoop[J]) runStream(ctx, work context.Context) error {
	st := &sendStream{
		window: l.settings.Concurrency,
		fetch: func(ctx context.Context, n int64) ([]libqueue.Message, error) {
			return l.queue.Fetch(ctx, min64(n, int64(l.settings.Fetch)), sendBlock)
		},
		reclaim: func(ctx context.Context, n int64) ([]libqueue.Message, error) {
			if l.clk.Now().Sub(l.lastReclaim) <= reclaimPeriod {
				return nil, nil
			}
			l.lastReclaim = l.clk.Now()
			return l.queue.Reclaim(ctx, sendReclaim, min64(n, int64(l.settings.Fetch)))
		},
		handle: l.handleOne,
		flush:  l.flushLog,
		ack:    l.queue.Ack,
		logger: l.logger,
		sleep:  time.Sleep,
		finalCtx: func() (context.Context, context.CancelFunc) {
			return context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		},
	}
	return st.run(ctx, work)
}

func min64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}

// handleOne — 한 건 처리. retry=true면 ACK하지 않아 reclaim이 재전달한다.
// 멱등: 임시 리스로 선점 → 전송/영구실패 시 7d 커밋(재전송 차단), 일시실패 시 리스 해제(재시도 허용).
func (l *SendLoop[J]) handleOne(ctx context.Context, m *libqueue.Message) ([]any, bool) {
	env := &m.Envelope
	job, idemK, messageID, ok := l.handler.Parse(env)
	if !ok {
		l.logger.Warn(l.name+" payload 불량 — skip", "msg_id", env.ID)
		return nil, false
	}
	now := l.clk.Now()
	prefix := l.handler.KeyPrefix()
	idemKey := fmt.Sprintf("%s:idem:%s:%s", prefix, env.TenantID, idemK)
	attemptsKey := fmt.Sprintf("%s:attempts:%s:%s", prefix, env.TenantID, idemK)
	retryAtKey := fmt.Sprintf("%s:retryat:%s:%s", prefix, env.TenantID, idemK)

	out := func(status, class, detail, providerID string, attempts int) SendOutcome {
		return SendOutcome{MessageID: messageID, Status: status, FailureClass: class,
			FailureDetail: detail, ProviderID: providerID, Attempts: attempts, At: now}
	}
	terminal := func(o SendOutcome) ([]any, bool) {
		l.handler.OnTerminal(ctx, env, job, o)
		return l.handler.Row(env, job, o), false
	}
	lease := statusProcessing + "|" + uuid.NewString()
	resumeDLQ := func(raw string) ([]any, bool) {
		var o SendOutcome
		_, err := finishDLQ(ctx, l.rdb, idemKey, attemptsKey, retryAtKey, raw, func(record pendingDLQ) error {
			o = out("failed", record.Class+"_exhausted", record.Detail, "", record.Attempts)
			o.MessageID, o.FailureID, o.At = record.MessageID, record.FailureID, record.At
			return l.handler.DLQ(ctx, env, job, o)
		})
		if err != nil {
			l.logger.Error("DLQ 저장/완료 실패 — pending 유지", "err", err, "idem", idemK)
			return nil, true
		}
		metrics.ChannelSends.WithLabelValues("failed").Inc()
		return terminal(o)
	}
	startDLQ := func(class, detail string, attempts int) ([]any, bool) {
		raw, err := beginDLQ(ctx, l.rdb, idemKey, lease, pendingDLQ{MessageID: messageID, Class: class,
			Detail: detail, Attempts: attempts, At: now})
		if err != nil {
			l.logger.Error("DLQ 대기 상태 기록 실패 — pending 유지", "err", err)
			return nil, true
		}
		return resumeDLQ(raw)
	}

	// 0) 백오프 대기 중이면 리스 없이 미룬다 → reclaim이 나중에 재전달.
	if ts, err := l.rdb.Get(ctx, retryAtKey).Int64(); err == nil && now.Unix() < ts {
		return nil, true
	}

	// 0b) 공급자 단위 정지·속도 제한 — 리스·시도 횟수를 쓰지 않고 retryat으로 미룬다.
	throttleKey := ""
	if th, ok := any(l.handler).(SendThrottler[J]); ok && l.throttle != nil {
		throttleKey = th.ThrottleKey(env, job)
	}

	// 1) 멱등 선점 (processing 리스).
	acquired, err := l.rdb.SetNX(ctx, idemKey, lease, idemLeaseTTL).Result()
	if err != nil {
		l.logger.Error("멱등 선점 실패", "err", err)
		return nil, true
	}
	if !acquired {
		// 이미 종결됐거나 처리 중. 결과를 보존해 로그만 다시 기록한다(재전송 없음).
		val, err := l.rdb.Get(ctx, idemKey).Result()
		if err != nil {
			return nil, true
		}
		switch {
		case strings.HasPrefix(val, statusDLQPending):
			return resumeDLQ(val)
		case strings.HasPrefix(val, statusSent+"|"):
			providerID := strings.TrimPrefix(val, statusSent+"|")
			metrics.ChannelSends.WithLabelValues("duplicate").Inc()
			if l.alreadyLogged(ctx, env, messageID, "sent") {
				return nil, false // 원본 로그가 살아 있다 — 재기록하면 리포트·계측이 행 수로 과다 집계된다
			}
			return l.handler.Row(env, job, out("sent", "", "provider_id="+providerID, providerID, 0)), false
		case strings.HasPrefix(val, statusFailed+"|"):
			if l.alreadyLogged(ctx, env, messageID, "failed") {
				return nil, false
			}
			return l.handler.Row(env, job, out("failed", strings.TrimPrefix(val, statusFailed+"|"), "", "", 0)), false
		default:
			return nil, true // A lease/unknown state never authorizes ACK.
		}
	}

	commitFailed := func(class string) {
		l.rdb.Set(ctx, idemKey, statusFailed+"|"+class, idemCommitTTL)
		l.rdb.Del(ctx, attemptsKey, retryAtKey)
	}
	// retryFail — 상한 내면 백오프 후 재시도(리스 해제), 초과면 DLQ 적재 후 종결.
	retryFail := func(class, detail string, retryAfter time.Duration) ([]any, bool) {
		n, ierr := l.rdb.Incr(ctx, attemptsKey).Result()
		if ierr == nil {
			l.rdb.Expire(ctx, attemptsKey, idemCommitTTL)
		}
		if ierr != nil {
			return nil, true
		}
		if n >= maxSendAttempts {
			return startDLQ(class, detail, int(n))
		}
		delay := retryAfter // 429 Retry-After 우선
		if delay <= 0 {
			delay = backoff(int(n))
		}
		l.deferUntil(ctx, retryAtKey, l.clk.Now().Add(delay))
		l.rdb.Del(ctx, idemKey) // 리스 해제
		return nil, true
	}
	priorAttempts, err := l.rdb.Get(ctx, attemptsKey).Int64()
	if err != nil && !errors.Is(err, redis.Nil) {
		return nil, true
	}
	if priorAttempts >= maxSendAttempts {
		return startDLQ("retryable", "retry budget already exhausted; prior failure detail unavailable", int(priorAttempts))
	}

	// 2) 크리덴셜 등 준비
	creds, found, err := l.handler.Resolve(ctx, env, job)
	if err != nil {
		return retryFail("retryable", "크리덴셜 조회 오류: "+err.Error(), 0)
	}
	if !found {
		commitFailed("credential_missing")
		metrics.ChannelSends.WithLabelValues("failed").Inc()
		return terminal(out("failed", "credential_missing", "크리덴셜 미등록/미검증", "", 0))
	}

	var sendErr error
	var class FailureClass
	for inProcess := 0; ; inProcess++ {
		if throttleKey != "" {
			until, ready := l.throttle.waitForTurn(ctx, throttleKey)
			if !ready {
				if !until.IsZero() {
					l.deferUntil(ctx, retryAtKey, until)
				}
				l.rdb.Eval(ctx, releaseSendLease, []string{idemKey}, lease)
				return nil, true
			}
		}
		if inProcess > 0 {
			owned, err := l.rdb.Eval(ctx, renewSendLease, []string{idemKey}, lease, int(idemLeaseTTL.Seconds())).Int()
			if err != nil || owned != 1 {
				return nil, true
			}
		}
		// 3) 전송
		var providerID string
		providerID, sendErr = l.handler.Send(ctx, env, job, creds)
		if sendErr == nil {
			l.rdb.Set(ctx, idemKey, statusSent+"|"+providerID, idemCommitTTL)
			l.rdb.Del(ctx, attemptsKey, retryAtKey)
			metrics.ChannelSends.WithLabelValues("sent").Inc()
			return terminal(out("sent", "", "", providerID, 0))
		}

		// 4) 실패 분류. 일시 실패만 재시도하고 나머지는 종결한다.
		// 주의(결과 불명): 요청 후 응답 전 네트워크 오류는 공급자가 이미 수신했을 수 있으나
		// retryable로 재시도한다 → at-least-once. 공급자 멱등키가 있으면 벤더가 흡수한다.
		class = l.handler.Classify(sendErr)
		if throttleKey != "" {
			if d := any(l.handler).(SendThrottler[J]).PauseFor(job, sendErr); d > 0 {
				until := l.throttle.pause(throttleKey, d)
				l.logger.Warn(l.name+" 공급자 일시 정지", "key", throttleKey, "until", until, "err", sendErr.Error())
			}
		}
		if class != FailureRetryable && class != FailureRateLimited {
			break
		}
		// Short delays are retried here, holding the lease: the stream redelivery path (retryat +
		// reclaim of entries idle >= sendReclaim) cannot bring a message back in under ~30-40 s, which
		// turned a 1 s Retry-After into a 30-60 s gap. Longer delays still go through retryFail.
		delay := RetryAfterOf(sendErr)
		if delay <= 0 {
			delay = inProcessBackoff(inProcess)
		}
		if throttleKey != "" {
			// A headerless FCM 429 pauses the project for a minute. A longer pause
			// learned from another message also takes precedence over local backoff.
			if remaining := l.throttle.pausedUntil(throttleKey).Sub(l.clk.Now()); remaining > delay {
				delay = remaining
			}
		}
		if l.settings.InProcessRetries <= inProcess || delay > maxInProcessRetryDelay {
			if delay > maxInProcessRetryDelay {
				return retryFail(class.String(), sendErr.Error(), delay)
			}
			return retryFail(class.String(), sendErr.Error(), RetryAfterOf(sendErr))
		}
		n, ierr := l.rdb.Incr(ctx, attemptsKey).Result()
		if ierr != nil {
			return nil, true // lease expires; reclaim retries
		}
		l.rdb.Expire(ctx, attemptsKey, idemCommitTTL)
		if n >= maxSendAttempts {
			return startDLQ(class.String(), sendErr.Error(), int(n))
		}
		if !sleepCtx(ctx, delay) {
			l.rdb.Eval(ctx, releaseSendLease, []string{idemKey}, lease)
			return nil, true
		}
	}
	// Permanent failure (the loop only breaks for non-retryable classes).
	commitFailed(class.String())
	metrics.ChannelSends.WithLabelValues("failed").Inc()
	return terminal(out("failed", class.String(), sendErr.Error(), "", 0))
}

// In-process retry of short provider delays (see handleOne): first backoffs when the provider gave
// no Retry-After, and the longest delay that is waited out while holding the lease.
const releaseSendLease = `if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end return 0`
const renewSendLease = `if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("EXPIRE", KEYS[1], ARGV[2]) end return 0`

const maxInProcessRetryDelay = 2 * time.Second

func inProcessBackoff(i int) time.Duration {
	if i <= 0 {
		return 500 * time.Millisecond
	}
	return time.Second
}

// sleepCtx waits d or until ctx ends; false means ctx ended.
func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// deferUntil — 시도 횟수를 쓰지 않고 retryat만 기록한다. 재전달(reclaim)이 그 뒤에 다시 집는다.
func (l *SendLoop[J]) deferUntil(ctx context.Context, retryAtKey string, until time.Time) {
	ts := until.Unix()
	if until.After(time.Unix(ts, 0)) {
		ts++ // 초 단위 올림 — 정지가 끝나기 전에 다시 보내지 않는다
	}
	l.rdb.Set(ctx, retryAtKey, ts, idemCommitTTL)
}

// alreadyLogged — 재전달된 종결 메시지의 message_log 행이 이미 있는지 본다.
// 재기록은 "CH 플러시 전에 죽어 원본 행이 유실된" 경우를 복구하려는 것인데, 원본이 살아 있을 때도
// 무조건 재기록하면 같은 message_id의 sent 행이 둘이 되고 리포트 "발송 접수"·계측 MV가 행 수로
// 과다 집계된다(M-4 카오스 3,000건에서 +9행). 이 경로는 재전달에서만 타므로 CH 점조회 비용은 드물다.
// 조회 실패면 true를 돌려주지 않는다 — 유실보다 과다 집계가 낫다.
func (l *SendLoop[J]) alreadyLogged(ctx context.Context, env *libqueue.Envelope, messageID, status string) bool {
	if l.ch == nil || messageID == "" {
		return false
	}
	row := l.ch.QueryRow(ctx, `SELECT count() FROM message_log
		WHERE tenant_id = ? AND app_id = ? AND message_id = ? AND status = ?`, env.TenantID, env.AppID, messageID, status)
	var n uint64
	if err := row.Scan(&n); err != nil {
		l.logger.Warn("message_log 중복 확인 실패 — 재기록", "err", err, "message_id", messageID)
		return false
	}
	return n > 0
}

func (l *SendLoop[J]) flushLog(ctx context.Context, rows [][]any) error {
	if len(rows) == 0 {
		return nil
	}
	batch, err := l.ch.PrepareBatch(ctx, `
		INSERT INTO message_log (tenant_id, app_id, message_id, idempotency_key,
			journey_id, journey_version, node_index, campaign_ref,
			user_id, device_id, channel, status, failure_class, failure_detail, sent_at,
			provider_message_id)`)
	if err != nil {
		return err
	}
	for _, r := range rows {
		if err := batch.Append(r...); err != nil {
			return err
		}
	}
	return batch.Send()
}
