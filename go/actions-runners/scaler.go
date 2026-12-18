package main

import (
	"context"
	"fmt"
	"log/slog"

	"github.com/actions/scaleset"
)

// hostView is the answer of `homelab runners --host`. The worker is the one
// workerPlacement already chose. Capacity is the spare slots that same
// answer reported. This process does not rank workers or jobs.
type hostView struct {
	OK       bool   `json:"ok"`
	Worker   string `json:"worker"`
	Capacity int    `json:"capacity"`
	Name     string `json:"name"`
	Running  int    `json:"running"`
	Code     string `json:"code"`
}

type applyBody struct {
	Worker    string `json:"worker,omitempty"`
	Name      string `json:"name,omitempty"`
	JITConfig string `json:"jitconfig,omitempty"`
	Stop      string `json:"stop,omitempty"`
}

// capacity is SetMaxRunners. The listener sends it as X-ScaleSetMaxCapacity.
type capacity interface {
	SetMaxRunners(count int)
}

// Scaler starts and stops runner processes. GitHub assigns each job to an
// idle runner in the scale set. Scale is idempotent: a redelivered message
// acquires the same jobs again and stops the same finished runner again.
type Scaler struct {
	min          int
	limits       capacity
	host         func(context.Context) (hostView, error)
	apply        func(context.Context, applyBody) error
	mint         func(context.Context, string) (string, error)
	acquire      func(context.Context, []int64) error
	logger       *slog.Logger
	lastAssigned int
}

func (s *Scaler) Scale(ctx context.Context, msg *scaleset.RunnerScaleSetMessage) error {
	if msg == nil {
		if s.lastAssigned < 0 {
			return nil
		}
		return s.reconcile(ctx, s.lastAssigned)
	}
	if err := s.acquireJobs(ctx, msg); err != nil {
		return err
	}
	for _, job := range msg.JobCompletedMessages {
		if err := s.apply(ctx, applyBody{Stop: job.RunnerName}); err != nil {
			return fmt.Errorf("stop runner %s: %w", job.RunnerName, err)
		}
	}
	if msg.Statistics == nil {
		return nil
	}
	s.lastAssigned = msg.Statistics.TotalAssignedJobs
	return s.reconcile(ctx, s.lastAssigned)
}

func (s *Scaler) acquireJobs(ctx context.Context, msg *scaleset.RunnerScaleSetMessage) error {
	if len(msg.JobAvailableMessages) == 0 {
		return nil
	}
	ids := make([]int64, 0, len(msg.JobAvailableMessages))
	for _, job := range msg.JobAvailableMessages {
		ids = append(ids, job.RunnerRequestID)
	}
	if err := s.acquire(ctx, ids); err != nil {
		return fmt.Errorf("acquire jobs: %w", err)
	}
	return nil
}

func (s *Scaler) reconcile(ctx context.Context, assigned int) error {
	for range 64 {
		view, err := s.host(ctx)
		if err != nil {
			return err
		}
		if !view.OK {
			return fmt.Errorf("runner host: %s", view.Code)
		}
		s.limits.SetMaxRunners(view.Capacity)
		target := desired(s.min, view.Capacity, assigned)
		if view.Running >= target {
			return nil
		}
		if view.Worker == "" || view.Name == "" {
			s.logger.Info(
				"no worker has capacity",
				slog.Int("running", view.Running),
				slog.Int("wanted", target),
			)
			return nil
		}
		if err := s.start(ctx, view); err != nil {
			return err
		}
	}
	return nil
}

func (s *Scaler) start(ctx context.Context, view hostView) error {
	jit, err := s.mint(ctx, view.Name)
	if err != nil {
		return fmt.Errorf("mint runner %s: %w", view.Name, err)
	}
	body := applyBody{Worker: view.Worker, Name: view.Name, JITConfig: jit}
	if err := s.apply(ctx, body); err != nil {
		return fmt.Errorf("start runner %s: %w", view.Name, err)
	}
	return nil
}
