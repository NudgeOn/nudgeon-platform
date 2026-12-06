package channel

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// SendLoopSettings — per-stream send loop tuning.
type SendLoopSettings struct {
	// Concurrency — messages of one batch handled at once (in-flight provider requests per process).
	// 1 = the original sequential loop.
	Concurrency int
	// Fetch — stream entries read per batch. Kept >= Concurrency so the window can fill.
	Fetch int
	// RatePerSec — token bucket per (app, provider) in this process. 0 = off. Only used by handlers
	// that implement SendThrottler (push).
	RatePerSec float64
	// Drain — on shutdown, how long in-flight sends may finish before their context is cancelled.
	Drain time.Duration
	// InProcessRetries — retryable failures with a delay <= 2 s are retried this many times inside
	// the handler (keeping the lease) before falling back to stream redelivery (>= 30 s). 0 = off.
	InProcessRetries int
}

// DefaultSendLoopSettings — the behaviour before concurrency existed (email, alimtalk).
func DefaultSendLoopSettings() SendLoopSettings {
	return SendLoopSettings{Concurrency: 1, Fetch: sendFetch, Drain: 8 * time.Second, InProcessRetries: 0}
}

// DefaultPushSendSettings — push talks to HTTP/2 providers that are built for many concurrent
// streams; 9,000/s per app+provider stays under FCM's default 600,000/min project quota.
func DefaultPushSendSettings() SendLoopSettings {
	return SendLoopSettings{Concurrency: 256, Fetch: 512, RatePerSec: 9000, Drain: 8 * time.Second, InProcessRetries: 2}
}

func (s SendLoopSettings) normalized() SendLoopSettings {
	if s.Concurrency < 1 {
		s.Concurrency = 1
	}
	if s.Fetch < s.Concurrency {
		s.Fetch = s.Concurrency
	}
	if s.Fetch < 1 {
		s.Fetch = sendFetch
	}
	if s.RatePerSec < 0 {
		s.RatePerSec = 0
	}
	if s.Drain < 0 {
		s.Drain = 0
	}
	return s
}

// SendLoopSettingsFromEnv overlays <PREFIX>_CONCURRENCY, <PREFIX>_FETCH, <PREFIX>_RATE_PER_SEC and
// <PREFIX>_DRAIN_SECONDS (e.g. prefix "SEND_PUSH") on def. A malformed value is an error — a typo
// must not silently fall back to a different throughput.
func SendLoopSettingsFromEnv(prefix string, def SendLoopSettings) (SendLoopSettings, error) {
	s := def
	get := func(name string) (string, bool) {
		v, ok := os.LookupEnv(prefix + "_" + name)
		v = strings.TrimSpace(v)
		return v, ok && v != ""
	}
	if v, ok := get("CONCURRENCY"); ok {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 4096 {
			return def, fmt.Errorf("%s_CONCURRENCY=%q: 1..4096 정수여야 합니다", prefix, v)
		}
		s.Concurrency = n
	}
	if v, ok := get("FETCH"); ok {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 10000 {
			return def, fmt.Errorf("%s_FETCH=%q: 1..10000 정수여야 합니다", prefix, v)
		}
		s.Fetch = n
	}
	if v, ok := get("RATE_PER_SEC"); ok {
		f, err := strconv.ParseFloat(v, 64)
		if err != nil || f < 0 {
			return def, fmt.Errorf("%s_RATE_PER_SEC=%q: 0 이상 숫자여야 합니다 (0 = 제한 없음)", prefix, v)
		}
		s.RatePerSec = f
	}
	if v, ok := get("INPROCESS_RETRIES"); ok {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 || n > 5 {
			return def, fmt.Errorf("%s_INPROCESS_RETRIES=%q: 0..5 정수여야 합니다", prefix, v)
		}
		s.InProcessRetries = n
	}
	if v, ok := get("DRAIN_SECONDS"); ok {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 || n > 600 {
			return def, fmt.Errorf("%s_DRAIN_SECONDS=%q: 0..600 정수여야 합니다", prefix, v)
		}
		s.Drain = time.Duration(n) * time.Second
	}
	return s.normalized(), nil
}
