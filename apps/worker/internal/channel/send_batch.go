package channel

import (
	"context"
	"fmt"
	"log/slog"
	"runtime/debug"
	"sync"

	libqueue "github.com/nudgeon/nudgeon-platform/packages/libqueue-go"
)

// The same gate is used by the running push worker and generic send loop.
// A pending DLQ write yields retry=true, so neither a terminal log nor ACK is
// produced. An unavailable log sink also keeps otherwise completed work pending.
func processSendBatch(ctx context.Context, messages []libqueue.Message,
	handle func(context.Context, *libqueue.Message) ([]any, bool),
	flush func(context.Context, [][]any) error, ack func(context.Context, ...string) error) error {
	return processSendBatchConcurrent(ctx, messages, 1, handle, flush, ack)
}

// processSendBatchConcurrent runs handle for up to concurrency messages at once, waits for every
// result, then keeps the original completion contract: one message_log flush, then one ACK of the
// messages that reached a terminal state. Rows and ACK ids keep the fetch order whatever order the
// handlers finish in. concurrency <= 1 is the original sequential loop (no goroutines).
//
// A handler that panics is treated as retry=true (no row, no ACK — redelivered by reclaim) so one
// bad message cannot take the batch's other results with it.
func processSendBatchConcurrent(ctx context.Context, messages []libqueue.Message, concurrency int,
	handle func(context.Context, *libqueue.Message) ([]any, bool),
	flush func(context.Context, [][]any) error, ack func(context.Context, ...string) error) error {
	type result struct {
		row   []any
		retry bool
	}
	results := make([]result, len(messages))
	safeHandle := func(i int) {
		defer func() {
			if r := recover(); r != nil {
				slog.Error("send handler panic — message left pending", "panic", r, "stream_id", messages[i].StreamID,
					"stack", string(debug.Stack()))
				results[i] = result{retry: true}
			}
		}()
		row, retry := handle(ctx, &messages[i])
		results[i] = result{row: row, retry: retry}
	}
	if concurrency <= 1 || len(messages) <= 1 {
		for i := range messages {
			safeHandle(i)
		}
	} else {
		sem := make(chan struct{}, concurrency)
		var wg sync.WaitGroup
		for i := range messages {
			sem <- struct{}{}
			wg.Add(1)
			go func(i int) {
				defer func() { <-sem; wg.Done() }()
				safeHandle(i) // each goroutine writes only its own index — no lock needed
			}(i)
		}
		wg.Wait()
	}

	rows := make([][]any, 0, len(messages))
	ids := make([]string, 0, len(messages))
	for i, r := range results {
		if r.row != nil {
			rows = append(rows, r.row)
		}
		if !r.retry {
			ids = append(ids, messages[i].StreamID)
		}
	}
	if err := flush(ctx, rows); err != nil {
		return fmt.Errorf("message_log flush: %w", err)
	}
	if err := ack(ctx, ids...); err != nil {
		return fmt.Errorf("queue ACK: %w", err)
	}
	return nil
}
