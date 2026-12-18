package main

import (
	"context"
	"errors"
	"log/slog"
	"testing"

	"github.com/actions/scaleset"
)

type limits struct{ max int }

func (l *limits) SetMaxRunners(count int) { l.max = count }

func TestScaleStartsTheAssignedCountNotTheMessageCount(t *testing.T) {
	var acquired []int64
	var started []string
	running := 0
	scaler := &Scaler{
		min:    0,
		limits: &limits{},
		logger: slog.New(slog.DiscardHandler),
		host: func(context.Context) (hostView, error) {
			return hostView{OK: true, Worker: "worker-one", Capacity: 4, Name: "hl.worker-one.1", Running: running}, nil
		},
		apply: func(_ context.Context, body applyBody) error {
			if body.Stop != "" {
				return errors.New("unexpected stop")
			}
			if body.JITConfig == "" || body.Worker != "worker-one" {
				t.Fatalf("start body lost the worker or the jit config")
			}
			started = append(started, body.Name)
			running++
			return nil
		},
		mint: func(_ context.Context, name string) (string, error) {
			return "jit-" + name, nil
		},
		acquire: func(_ context.Context, ids []int64) error {
			acquired = ids
			return nil
		},
		lastAssigned: -1,
	}
	message := &scaleset.RunnerScaleSetMessage{
		Statistics: &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 2},
		JobAvailableMessages: []*scaleset.JobAvailable{
			{JobMessageBase: scaleset.JobMessageBase{RunnerRequestID: 10}},
			{JobMessageBase: scaleset.JobMessageBase{RunnerRequestID: 11}},
			{JobMessageBase: scaleset.JobMessageBase{RunnerRequestID: 12}},
		},
	}
	if err := scaler.Scale(context.Background(), message); err != nil {
		t.Fatal(err)
	}
	if len(acquired) != 3 || len(started) != 2 || started[0] != "hl.worker-one.1" {
		t.Fatalf("acquired %v started %v", acquired, started)
	}
	if scaler.limits.(*limits).max != 4 {
		t.Fatalf("max capacity %d", scaler.limits.(*limits).max)
	}
}

func TestScaleStopsAFinishedRunner(t *testing.T) {
	var stopped string
	scaler := &Scaler{
		min:    0,
		limits: &limits{},
		logger: slog.New(slog.DiscardHandler),
		host: func(context.Context) (hostView, error) {
			return hostView{OK: true, Capacity: 4, Running: 0}, nil
		},
		apply: func(_ context.Context, body applyBody) error {
			stopped = body.Stop
			return nil
		},
		mint:    func(context.Context, string) (string, error) { return "", nil },
		acquire: func(context.Context, []int64) error { return nil },
		lastAssigned: -1,
	}
	message := &scaleset.RunnerScaleSetMessage{
		Statistics: &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 0},
		JobCompletedMessages: []*scaleset.JobCompleted{
			{RunnerName: "hl.worker-one.1"},
		},
	}
	if err := scaler.Scale(context.Background(), message); err != nil {
		t.Fatal(err)
	}
	if stopped != "hl.worker-one.1" {
		t.Fatalf("stopped %q", stopped)
	}
}

func TestScaleReconcilesCachedStatisticsWhenThePollTimesOut(t *testing.T) {
	started := 0
	running := 0
	scaler := &Scaler{
		min:    0,
		limits: &limits{},
		logger: slog.New(slog.DiscardHandler),
		host: func(context.Context) (hostView, error) {
			return hostView{OK: true, Worker: "worker-one", Capacity: 4, Name: "hl.worker-one.1", Running: running}, nil
		},
		apply: func(_ context.Context, body applyBody) error {
			if body.Stop != "" {
				t.Fatal("unexpected stop")
			}
			started++
			running++
			return nil
		},
		mint:    func(context.Context, string) (string, error) { return "jit", nil },
		acquire: func(context.Context, []int64) error { return nil },
		lastAssigned: -1,
	}
	message := &scaleset.RunnerScaleSetMessage{
		Statistics: &scaleset.RunnerScaleSetStatistic{TotalAssignedJobs: 1},
	}
	if err := scaler.Scale(context.Background(), message); err != nil {
		t.Fatal(err)
	}
	if started != 1 {
		t.Fatalf("started %d", started)
	}
	if err := scaler.Scale(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if started != 1 {
		t.Fatalf("nil poll started %d", started)
	}
}

func TestScaleIgnoresATimeoutBeforeAnyStatistics(t *testing.T) {
	called := false
	scaler := &Scaler{
		limits: &limits{},
		logger: slog.New(slog.DiscardHandler),
		host: func(context.Context) (hostView, error) {
			called = true
			return hostView{}, nil
		},
		apply:   func(context.Context, applyBody) error { return nil },
		mint:    func(context.Context, string) (string, error) { return "", nil },
		acquire: func(context.Context, []int64) error { return nil },
		lastAssigned: -1,
	}
	if err := scaler.Scale(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if called {
		t.Fatal("hosted before any statistics")
	}
}
