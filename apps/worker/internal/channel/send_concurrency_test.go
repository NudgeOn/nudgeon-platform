package channel

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/nudgeon/nudgeon-platform/apps/worker/internal/clock"
	libqueue "github.com/nudgeon/nudgeon-platform/packages/libqueue-go"
)

func batchOf(n int) []libqueue.Message {
	msgs := make([]libqueue.Message, n)
	for i := range msgs {
		msgs[i] = libqueue.Message{StreamID: fmt.Sprintf("%d-0", i)}
	}
	return msgs
}

// Rows and ACK ids keep fetch order even when handlers finish in reverse order, and the window
// really runs handlers concurrently (never above the limit).
func TestConcurrentBatchKeepsOrderAndBoundsInFlight(t *testing.T) {
	const n, limit = 64, 8
	msgs := batchOf(n)
	var inFlight, peak atomic.Int32
	handle := func(_ context.Context, m *libqueue.Message) ([]any, bool) {
		cur := inFlight.Add(1)
		for {
			p := peak.Load()
			if cur <= p || peak.CompareAndSwap(p, cur) {
				break
			}
		}
		var i int
		fmt.Sscanf(m.StreamID, "%d-0", &i)
		time.Sleep(time.Duration(n-i) * 200 * time.Microsecond) // later messages finish first
		inFlight.Add(-1)
		return []any{m.StreamID}, i%5 == 0 // every 5th stays pending
	}
	var rows [][]any
	var acked []string
	flush := func(_ context.Context, r [][]any) error { rows = r; return nil }
	ack := func(_ context.Context, ids ...string) error { acked = ids; return nil }
	if err := processSendBatchConcurrent(context.Background(), msgs, limit, handle, flush, ack); err != nil {
		t.Fatal(err)
	}
	if p := peak.Load(); p < 2 || p > limit {
		t.Fatalf("peak in-flight %d, want 2..%d", p, limit)
	}
	if len(rows) != n {
		t.Fatalf("rows=%d", len(rows))
	}
	for i, r := range rows {
		if r[0] != msgs[i].StreamID {
			t.Fatalf("row %d = %v, want %s (fetch order)", i, r[0], msgs[i].StreamID)
		}
	}
	want := []string{}
	for i := range msgs {
		if i%5 != 0 {
			want = append(want, msgs[i].StreamID)
		}
	}
	if fmt.Sprint(acked) != fmt.Sprint(want) {
		t.Fatalf("acked %v\nwant  %v", acked, want)
	}
}

// A panicking handler leaves only its own message pending; the others are logged and ACKed.
func TestConcurrentBatchPanicDoesNotLoseOthers(t *testing.T) {
	for _, conc := range []int{1, 4} {
		msgs := batchOf(6)
		handle := func(_ context.Context, m *libqueue.Message) ([]any, bool) {
			if m.StreamID == "2-0" {
				panic("boom")
			}
			return []any{m.StreamID}, false
		}
		var rows [][]any
		var acked []string
		err := processSendBatchConcurrent(context.Background(), msgs, conc,
			handle, func(_ context.Context, r [][]any) error { rows = r; return nil },
			func(_ context.Context, ids ...string) error { acked = ids; return nil })
		if err != nil {
			t.Fatal(err)
		}
		if len(rows) != 5 || len(acked) != 5 {
			t.Fatalf("conc=%d rows=%d acked=%v", conc, len(rows), acked)
		}
		for _, id := range acked {
			if id == "2-0" {
				t.Fatalf("conc=%d: panicked message was ACKed", conc)
			}
		}
	}
}

// A failed log flush still authorizes no ACK, whatever the concurrency.
func TestConcurrentBatchFlushFailureBlocksAck(t *testing.T) {
	var ackCalls atomic.Int32
	err := processSendBatchConcurrent(context.Background(), batchOf(10), 4,
		func(_ context.Context, m *libqueue.Message) ([]any, bool) { return []any{1}, false },
		func(context.Context, [][]any) error { return errors.New("clickhouse down") },
		func(context.Context, ...string) error { ackCalls.Add(1); return nil })
	if err == nil || ackCalls.Load() != 0 {
		t.Fatalf("err=%v ack calls=%d", err, ackCalls.Load())
	}
}

type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) Now() time.Time      { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *fakeClock) add(d time.Duration) { c.mu.Lock(); c.t = c.t.Add(d); c.mu.Unlock() }

func TestThrottleBucketPacesAndDefersLongWaits(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	th := newThrottle(10, clk.Now) // 10/s, burst 10
	for i := 0; i < 10; i++ {
		if w, ok := th.reserve("a", time.Second); !ok || w != 0 {
			t.Fatalf("burst token %d: wait=%v ok=%v", i, w, ok)
		}
	}
	if w, ok := th.reserve("a", time.Second); !ok || w != 100*time.Millisecond {
		t.Fatalf("11th: wait=%v ok=%v, want 100ms", w, ok)
	}
	// Queue up 9 more (each 100 ms later); the next would need > 1 s → deferred, no token taken.
	for i := 0; i < 9; i++ {
		th.reserve("a", time.Second)
	}
	if w, ok := th.reserve("a", time.Second); ok || w <= time.Second {
		t.Fatalf("over max wait: wait=%v ok=%v", w, ok)
	}
	if w, ok := th.reserve("b", time.Second); !ok || w != 0 {
		t.Fatalf("other key must have its own bucket: wait=%v ok=%v", w, ok)
	}
	clk.add(3 * time.Second) // refill (capped at burst)
	if w, ok := th.reserve("a", time.Second); !ok || w != 0 {
		t.Fatalf("after refill: wait=%v ok=%v", w, ok)
	}
	if w, ok := newThrottle(0, clk.Now).reserve("a", 0); !ok || w != 0 {
		t.Fatal("rate 0 must disable the bucket")
	}
}

func TestThrottlePauseExpiresAndLongerWins(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	th := newThrottle(0, clk.Now)
	if !th.pausedUntil("a").IsZero() {
		t.Fatal("not paused initially")
	}
	until := th.pause("a", 30*time.Second)
	th.pause("a", 5*time.Second) // shorter pause must not shorten the active one
	if got := th.pausedUntil("a"); !got.Equal(until) {
		t.Fatalf("pausedUntil=%v want %v", got, until)
	}
	if !th.pausedUntil("b").IsZero() {
		t.Fatal("pause leaked to another key")
	}
	clk.add(31 * time.Second)
	if !th.pausedUntil("a").IsZero() {
		t.Fatal("pause did not expire")
	}
}

func TestPushPauseForClassifiesProviderWideSignals(t *testing.T) {
	w := &PushWorker{plugin: NewPushPlugin(&fakeClock{})}
	fcm, apns := &PushJob{Kind: "push_fcm"}, &PushJob{Kind: "push_apns"}
	cases := []struct {
		name string
		job  *PushJob
		err  error
		want time.Duration
	}{
		{"fcm 429 with retry-after", fcm, classifyFCMError(429, nil, 7*time.Second), 7 * time.Second},
		{"fcm 429 without retry-after → 60s", fcm, classifyFCMError(429, nil, 0), 60 * time.Second},
		{"fcm 503 with retry-after", fcm, classifyFCMError(503, nil, 3*time.Second), 3 * time.Second},
		{"fcm 503 without retry-after", fcm, classifyFCMError(503, nil, 0), 0},
		{"apns 429 is per device token", apns, classifyAPNSError(429, []byte(`{"reason":"TooManyRequests"}`), 5*time.Second), 0},
		{"apns 503 with retry-after", apns, classifyAPNSError(503, nil, 2*time.Second), 2 * time.Second},
		{"unregistered", fcm, classifyFCMError(404, nil, 0), 0},
	}
	for _, c := range cases {
		if got := w.PauseFor(c.job, c.err); got != c.want {
			t.Errorf("%s: PauseFor=%v want %v", c.name, got, c.want)
		}
	}
}

func TestSendLoopSettingsFromEnv(t *testing.T) {
	t.Setenv("SEND_X_CONCURRENCY", "64")
	t.Setenv("SEND_X_FETCH", "10") // below concurrency → raised to it
	t.Setenv("SEND_X_RATE_PER_SEC", "250.5")
	t.Setenv("SEND_X_DRAIN_SECONDS", "3")
	s, err := SendLoopSettingsFromEnv("SEND_X", DefaultSendLoopSettings())
	if err != nil {
		t.Fatal(err)
	}
	if s.Concurrency != 64 || s.Fetch != 64 || s.RatePerSec != 250.5 || s.Drain != 3*time.Second {
		t.Fatalf("%+v", s)
	}
	t.Setenv("SEND_X_CONCURRENCY", "lots")
	if _, err := SendLoopSettingsFromEnv("SEND_X", DefaultSendLoopSettings()); err == nil {
		t.Fatal("malformed value accepted")
	}
	if d := DefaultSendLoopSettings(); d.Concurrency != 1 || d.Fetch != sendFetch {
		t.Fatalf("email/alimtalk default changed: %+v", d)
	}
}

// fakeStreamQueue hands out a fixed set of messages, then nothing.
type fakeStreamQueue struct {
	mu   sync.Mutex
	msgs []libqueue.Message
}

func (q *fakeStreamQueue) fetch(ctx context.Context, n int64) ([]libqueue.Message, error) {
	q.mu.Lock()
	if len(q.msgs) == 0 {
		q.mu.Unlock()
		select { // like XREADGROUP BLOCK
		case <-ctx.Done():
		case <-time.After(5 * time.Millisecond):
		}
		return nil, nil
	}
	if int(n) > len(q.msgs) {
		n = int64(len(q.msgs))
	}
	out := q.msgs[:n]
	q.msgs = q.msgs[n:]
	q.mu.Unlock()
	return out, nil
}

type streamSink struct {
	mu      sync.Mutex
	rows    int
	acked   map[string]bool
	flushes int
	failN   int // fail this many flushes first
}

func (k *streamSink) flush(_ context.Context, rows [][]any) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.flushes++
	if k.failN > 0 {
		k.failN--
		return errors.New("clickhouse down")
	}
	k.rows += len(rows)
	return nil
}

func (k *streamSink) ack(_ context.Context, ids ...string) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	for _, id := range ids {
		if k.acked[id] {
			return fmt.Errorf("double ACK %s", id)
		}
		k.acked[id] = true
	}
	return nil
}

func newTestStream(q *fakeStreamQueue, sink *streamSink, window int,
	handle func(context.Context, *libqueue.Message) ([]any, bool)) *sendStream {
	return &sendStream{
		window: window, fetch: q.fetch, handle: handle, flush: sink.flush, ack: sink.ack,
		logger: slog.Default(), sleep: func(time.Duration) {},
		finalCtx: func() (context.Context, context.CancelFunc) { return context.WithCancel(context.Background()) },
	}
}

// The stream keeps the window full, never exceeds it, logs every terminal row, ACKs exactly the
// non-retry messages once, and a panicking handler only leaves its own message pending.
func TestSendStreamWindowAckAndPanic(t *testing.T) {
	const n, window = 300, 32
	q := &fakeStreamQueue{msgs: batchOf(n)}
	sink := &streamSink{acked: map[string]bool{}}
	var inFlight, peak atomic.Int32
	done := make(chan struct{})
	var handled atomic.Int32
	handle := func(_ context.Context, m *libqueue.Message) ([]any, bool) {
		cur := inFlight.Add(1)
		for p := peak.Load(); cur > p && !peak.CompareAndSwap(p, cur); p = peak.Load() {
		}
		defer inFlight.Add(-1)
		time.Sleep(2 * time.Millisecond)
		var i int
		fmt.Sscanf(m.StreamID, "%d-0", &i)
		if handled.Add(1) == n {
			close(done)
		}
		switch {
		case i == 7:
			panic("boom")
		case i%10 == 0:
			return nil, true // pending (backoff)
		}
		return []any{m.StreamID}, false
	}
	ctx, cancel := context.WithCancel(context.Background())
	st := newTestStream(q, sink, window, handle)
	errc := make(chan error, 1)
	go func() { errc <- st.run(ctx, context.Background()) }()
	<-done
	cancel()
	if err := <-errc; !errors.Is(err, context.Canceled) {
		t.Fatalf("run: %v", err)
	}
	if p := peak.Load(); p < window/2 || p > window {
		t.Fatalf("peak in-flight %d, want <= %d and near it", p, window)
	}
	wantAck := 0
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("%d-0", i)
		expect := i != 7 && i%10 != 0
		if expect {
			wantAck++
		}
		if sink.acked[id] != expect {
			t.Fatalf("message %s acked=%v want %v", id, sink.acked[id], expect)
		}
	}
	if sink.rows != wantAck {
		t.Fatalf("rows=%d want %d", sink.rows, wantAck)
	}
}

// A failed flush ACKs nothing of that group; later groups still complete.
func TestSendStreamFlushFailureLeavesGroupPending(t *testing.T) {
	q := &fakeStreamQueue{msgs: batchOf(20)}
	sink := &streamSink{acked: map[string]bool{}, failN: 1}
	var handled atomic.Int32
	done := make(chan struct{})
	handle := func(_ context.Context, m *libqueue.Message) ([]any, bool) {
		time.Sleep(50 * time.Millisecond) // 20 msgs / window 4 ≈ 250 ms → spans several flush groups
		if handled.Add(1) == 20 {
			close(done)
		}
		return []any{1}, false
	}
	ctx, cancel := context.WithCancel(context.Background())
	st := newTestStream(q, sink, 4, handle)
	errc := make(chan error, 1)
	go func() { errc <- st.run(ctx, context.Background()) }()
	<-done
	cancel()
	<-errc
	if len(sink.acked) == 0 || len(sink.acked) == 20 {
		t.Fatalf("acked %d of 20 — the failed group must stay pending, the rest complete", len(sink.acked))
	}
	if sink.rows != len(sink.acked) {
		t.Fatalf("rows %d != acked %d", sink.rows, len(sink.acked))
	}
}

// Shutdown stops fetching but lets in-flight sends finish (drain) and completes them.
func TestSendStreamDrainsInFlightOnShutdown(t *testing.T) {
	q := &fakeStreamQueue{msgs: batchOf(8)}
	sink := &streamSink{acked: map[string]bool{}}
	started := make(chan struct{}, 8)
	release := make(chan struct{})
	handle := func(work context.Context, m *libqueue.Message) ([]any, bool) {
		started <- struct{}{}
		<-release
		if work.Err() != nil {
			return nil, true
		}
		return []any{m.StreamID}, false
	}
	ctx, cancel := context.WithCancel(context.Background())
	st := newTestStream(q, sink, 8, handle)
	errc := make(chan error, 1)
	go func() { errc <- st.run(ctx, context.Background()) }()
	for i := 0; i < 8; i++ {
		<-started
	}
	cancel() // shutdown while all 8 are in flight
	close(release)
	<-errc
	if len(sink.acked) != 8 || sink.rows != 8 {
		t.Fatalf("drain lost in-flight work: acked=%d rows=%d", len(sink.acked), sink.rows)
	}
}

// flakyPlugin fails the first `fails` sends with err, then succeeds.
type flakyPlugin struct {
	mockPlugin
	fails int
	err   error
}

func (f *flakyPlugin) Send(ctx context.Context, req SendRequest) (SendResult, error) {
	f.sends++
	if f.sends <= f.fails {
		return SendResult{}, f.err
	}
	return SendResult{ProviderID: "prov-ok"}, nil
}

// A 429 with Retry-After 1 s (or a 503 without one) is retried inside the handler and delivered in
// the same call, instead of waiting >= 30 s for stream redelivery. Attempts are still counted.
func TestShortRetryDelayIsRetriedInProcess(t *testing.T) {
	master := testMasterKey()
	for _, tc := range []struct {
		name string
		err  error
	}{
		{"429 retry-after 1s", NewRateLimitError(time.Second, "429")},
		{"503 no retry-after", NewSendError(FailureRetryable, "503")},
	} {
		store := newPushStore(t, master, `{}`)
		plugin := &flakyPlugin{fails: 1, err: tc.err}
		h, _, mr, _ := newPushLoop(t, store, master, nil)
		h.plugin = plugin
		loop := NewSendLoop[*PushJob]("push-test", h, nil, redis.NewClient(&redis.Options{Addr: mr.Addr()}), nil, clock.Real{},
			slog.New(slog.NewTextHandler(io.Discard, nil))).Configure(SendLoopSettings{Concurrency: 1, Fetch: 1, InProcessRetries: 2})
		row, retry := loop.handleOne(context.Background(), pushMsg(t, nil))
		if retry || row == nil || row[11] != "sent" || plugin.sends != 2 {
			t.Fatalf("%s: row=%v retry=%v sends=%d", tc.name, row, retry, plugin.sends)
		}
	}
	// A delay above the in-process limit still goes back to the stream (retry=true, lease released).
	store := newPushStore(t, master, `{}`)
	plugin := &flakyPlugin{fails: 1, err: NewRateLimitError(30*time.Second, "429")}
	h, _, mr, fk := newPushLoop(t, store, master, nil)
	h.plugin = plugin
	loop := NewSendLoop[*PushJob]("push-test", h, nil, redis.NewClient(&redis.Options{Addr: mr.Addr()}), nil, fk,
		slog.New(slog.NewTextHandler(io.Discard, nil))).Configure(SendLoopSettings{Concurrency: 1, Fetch: 1, InProcessRetries: 2})
	if row, retry := loop.handleOne(context.Background(), pushMsg(t, nil)); !retry || row != nil || plugin.sends != 1 {
		t.Fatalf("long delay: row=%v retry=%v sends=%d", row, retry, plugin.sends)
	}
}

func TestFCMRetryHonorsProjectPauseAndRateBudget(t *testing.T) {
	for _, tc := range []struct {
		name    string
		failure error
		rate    float64
		wait    time.Duration
	}{
		{"headerless 429", NewRateLimitError(0, "quota"), 0, time.Minute},
		{"retry consumes a rate token", NewSendError(FailureRetryable, "503"), 0.1, 10 * time.Second},
	} {
		t.Run(tc.name, func(t *testing.T) {
			key := testMasterKey()
			h, loop, mr, clk := newPushLoop(t, newPushStore(t, key, `{}`), key, nil)
			provider := &flakyPlugin{fails: 1, err: tc.failure}
			h.plugin = provider
			loop.Configure(SendLoopSettings{InProcessRetries: 2, RatePerSec: tc.rate})
			msg := pushMsg(t, nil)
			pending := func() {
				t.Helper()
				row, retry := loop.handleOne(context.Background(), msg)
				if row != nil || !retry || provider.sends != 1 {
					t.Fatalf("row=%v retry=%v provider calls=%d", row, retry, provider.sends)
				}
			}
			pending()
			clk.Advance(tc.wait - time.Second)
			pending()
			if count, err := mr.Get(pushKeyPrefix + ":attempts:t1:idem-push-1"); err != nil || count != "1" {
				t.Fatalf("attempts=%q err=%v", count, err)
			}
			clk.Advance(time.Second)
			row, retry := loop.handleOne(context.Background(), msg)
			if retry || row == nil || row[11] != "sent" || provider.sends != 2 {
				t.Fatalf("resume: row=%v retry=%v calls=%d", row, retry, provider.sends)
			}
		})
	}
}
