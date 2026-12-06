package main

import (
	"flag"
	"strings"
	"testing"
)

func TestRejectPositionalArgs(t *testing.T) {
	// The compose form that used to run the default role silently.
	fs := flag.NewFlagSet("w", flag.ContinueOnError)
	role := fs.String("role", "all", "")
	if err := fs.Parse([]string{"/nudgeon-worker", "--role=scheduler"}); err != nil {
		t.Fatal(err)
	}
	if *role != "all" {
		t.Fatalf("precondition: flag parsing should stop at the path, role=%q", *role)
	}
	err := rejectPositionalArgs(fs.Args())
	if err == nil || !strings.Contains(err.Error(), "/nudgeon-worker") {
		t.Fatalf("stray args must be rejected, got %v", err)
	}
	fs2 := flag.NewFlagSet("w", flag.ContinueOnError)
	fs2.String("role", "all", "")
	if err := fs2.Parse([]string{"--role=scheduler"}); err != nil {
		t.Fatal(err)
	}
	if err := rejectPositionalArgs(fs2.Args()); err != nil {
		t.Fatalf("flags only must pass: %v", err)
	}
}
