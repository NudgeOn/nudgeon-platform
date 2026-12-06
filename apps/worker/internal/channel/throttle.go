package channel

import (
	"context"
	"sync"
	"time"
)

// throttle — per (app, provider) send pacing for one worker process.
//
//   - Token bucket: rate tokens/sec with a burst of one second's worth. reserve() takes a token now
//     or says how long until one is free. Scope is this process: with N worker processes an app can
//     reach N × rate, so set the rate to (provider quota ÷ processes). FCM's default project quota is
//     600,000/min (10,000/s).
//   - Pause: a provider-wide "stop until T" learned from a 429 / 503 with Retry-After. Every message
//     for that key is deferred to T without burning a send attempt or a provider request.
//
// Both are in-memory: a restart forgets them, and other processes learn a pause from their own
// first 429. That keeps the hot path free of extra Redis round trips.
type throttle struct {
	rate float64 // tokens per second; <= 0 disables the bucket (pauses still apply)
	now  func() time.Time

	mu      sync.Mutex
	buckets map[string]*bucket
	paused  map[string]time.Time
}

type bucket struct {
	tokens float64
	last   time.Time
}

func newThrottle(ratePerSec float64, now func() time.Time) *throttle {
	return &throttle{rate: ratePerSec, now: now, buckets: map[string]*bucket{}, paused: map[string]time.Time{}}
}

// pausedUntil returns the end of an active pause for key, or the zero time.
func (t *throttle) pausedUntil(key string) time.Time {
	t.mu.Lock()
	defer t.mu.Unlock()
	until, ok := t.paused[key]
	if !ok {
		return time.Time{}
	}
	if !t.now().Before(until) {
		delete(t.paused, key)
		return time.Time{}
	}
	return until
}

// pause stops key until now+d. A longer existing pause wins.
func (t *throttle) pause(key string, d time.Duration) time.Time {
	t.mu.Lock()
	defer t.mu.Unlock()
	until := t.now().Add(d)
	if cur, ok := t.paused[key]; ok && cur.After(until) {
		return cur
	}
	t.paused[key] = until
	return until
}

// reserve takes one token for key if it can be had within maxWait and returns how long the caller
// must wait before sending (0 = now). ok=false means the wait would exceed maxWait; no token is
// taken and wait is the estimated time until one is free.
func (t *throttle) reserve(key string, maxWait time.Duration) (wait time.Duration, ok bool) {
	if t.rate <= 0 {
		return 0, true
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	burst := t.rate
	if burst < 1 {
		burst = 1
	}
	b, found := t.buckets[key]
	if !found {
		b = &bucket{tokens: burst, last: now}
		t.buckets[key] = b
	}
	if elapsed := now.Sub(b.last).Seconds(); elapsed > 0 {
		b.tokens += elapsed * t.rate
		if b.tokens > burst {
			b.tokens = burst
		}
		b.last = now
	}
	// Tokens may go negative: each reservation queues behind the previous ones.
	need := 1 - b.tokens
	if need <= 0 {
		b.tokens--
		return 0, true
	}
	wait = time.Duration(need / t.rate * float64(time.Second))
	if wait > maxWait {
		return wait, false
	}
	b.tokens--
	return wait, true
}

// waitForTurn applies the same rate budget to each physical provider call.
// Another sender can extend a pause while we sleep; check again before dispatch.
func (t *throttle) waitForTurn(ctx context.Context, key string) (time.Time, bool) {
	if until := t.pausedUntil(key); !until.IsZero() {
		wait := until.Sub(t.now())
		if wait > maxThrottleWait {
			return until, false
		}
		if !sleepCtx(ctx, wait) {
			return time.Time{}, false
		}
	}
	wait, ok := t.reserve(key, maxThrottleWait)
	if !ok {
		return t.now().Add(wait), false
	}
	if wait > 0 && !sleepCtx(ctx, wait) {
		return time.Time{}, false
	}
	until := t.pausedUntil(key)
	return until, until.IsZero() && ctx.Err() == nil
}
