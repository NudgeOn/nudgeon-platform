package channel

import (
	"context"
	"log/slog"
	"runtime/debug"
	"sync"
	"time"

	libqueue "github.com/nudgeon/nudgeon-platform/packages/libqueue-go"
)

// streamFlushRows / streamFlushEvery — completed results are logged and ACKed in groups: whichever
// comes first. Rows are never ACKed before their message_log flush succeeded.
const (
	streamFlushRows  = 500
	streamFlushEvery = 200 * time.Millisecond
)

type streamResult struct {
	streamID string
	row      []any
	retry    bool
}

// sendStream — the concurrent send path: a fetcher keeps up to window messages in flight, a pool
// of handlers sends them, and a collector flushes message_log and ACKs completed work in groups.
//
// The batch-barrier variant (processSendBatchConcurrent) waits for the slowest message of each
// batch before fetching more; with provider latency p99 ≈ 600 ms that idled most of the window
// (measured: 256 in flight but 458 sends/s at p50 100 ms). Here a slot is refilled as soon as it
// frees up, so throughput ≈ window ÷ mean latency.
type sendStream struct {
	window   int
	fetch    func(ctx context.Context, count int64) ([]libqueue.Message, error)
	reclaim  func(ctx context.Context, count int64) ([]libqueue.Message, error)
	handle   func(context.Context, *libqueue.Message) ([]any, bool)
	flush    func(context.Context, [][]any) error
	ack      func(context.Context, ...string) error
	logger   *slog.Logger
	sleep    func(time.Duration) // test seam for the fetch-error backoff
	finalCtx func() (context.Context, context.CancelFunc)
}

// run fetches on ctx (stops on shutdown) and sends/flushes on work (outlives shutdown by the drain
// window). It returns when ctx is done and every in-flight message has been collected.
func (s *sendStream) run(ctx, work context.Context) error {
	results := make(chan streamResult, s.window)
	slots := make(chan struct{}, s.window)
	var inFlight sync.WaitGroup

	collectorDone := make(chan struct{})
	go func() {
		defer close(collectorDone)
		s.collect(work, results)
	}()

	dispatch := func(m libqueue.Message) {
		slots <- struct{}{}
		inFlight.Add(1)
		go func() {
			defer func() { <-slots; inFlight.Done() }()
			res := streamResult{streamID: m.StreamID, retry: true}
			func() {
				defer func() {
					if r := recover(); r != nil {
						s.logger.Error("send handler panic — message left pending", "panic", r,
							"stream_id", m.StreamID, "stack", string(debug.Stack()))
					}
				}()
				res.row, res.retry = s.handle(work, &m)
			}()
			results <- res
		}()
	}

	var err error
	for ctx.Err() == nil {
		free := s.window - len(slots)
		if free <= 0 {
			// Window full: block until one slot frees (or shutdown).
			select {
			case slots <- struct{}{}:
				<-slots
			case <-ctx.Done():
			}
			continue
		}
		msgs, ferr := s.fetch(ctx, int64(free))
		if ferr != nil {
			if ctx.Err() != nil {
				break
			}
			s.logger.Error("fetch 실패", "err", ferr)
			s.sleep(time.Second)
			continue
		}
		if s.reclaim != nil {
			if reclaimed, rerr := s.reclaim(ctx, int64(free)); rerr == nil {
				msgs = append(msgs, reclaimed...)
			}
		}
		for _, m := range msgs {
			dispatch(m)
		}
	}
	inFlight.Wait()
	close(results)
	<-collectorDone
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	return err
}

// collect groups finished results and completes them: flush rows, then ACK the non-retry ids.
// A failed flush drops that group without ACK — those messages are redelivered by reclaim and their
// stored Redis outcome is re-logged (same contract as the batch path).
func (s *sendStream) collect(work context.Context, results <-chan streamResult) {
	var rows [][]any
	var ids []string
	ticker := time.NewTicker(streamFlushEvery)
	defer ticker.Stop()
	complete := func(ctx context.Context) {
		if len(rows) == 0 && len(ids) == 0 {
			return
		}
		if err := s.flush(ctx, rows); err != nil {
			s.logger.Error("message_log flush 실패 — 재전달로 복구", "err", err, "rows", len(rows))
		} else if err := s.ack(ctx, ids...); err != nil {
			s.logger.Error("queue ACK 실패 — 재전달로 복구", "err", err, "ids", len(ids))
		}
		rows, ids = rows[:0], ids[:0]
	}
	for {
		select {
		case r, ok := <-results:
			if !ok {
				// Final group: the work context may already be cancelled by the drain deadline.
				ctx, cancel := s.finalCtx()
				complete(ctx)
				cancel()
				return
			}
			if r.row != nil {
				rows = append(rows, r.row)
			}
			if !r.retry {
				ids = append(ids, r.streamID)
			}
			if len(rows) >= streamFlushRows || len(ids) >= streamFlushRows {
				complete(work)
			}
		case <-ticker.C:
			complete(work)
		}
	}
}
