// Command actions-runners is the manager's GitHub Actions scale-set listener.
// Session, long-poll, ack and the desired runner count belong to
// github.com/actions/scaleset. This process only mints the JIT config GitHub
// returns and asks homelab to start that process on a worker homelab's
// existing placement already chose. It does not delete the scale set on
// exit: a manager restart must leave the set registered.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"os/signal"
	"syscall"
	"time"

	"github.com/actions/scaleset"
	"github.com/actions/scaleset/listener"
)

type config struct {
	Organization   string   `json:"organization"`
	Name           string   `json:"name"`
	Group          string   `json:"group"`
	Labels         []string `json:"labels"`
	Min            int      `json:"min"`
	ClientID       string   `json:"clientId"`
	InstallationID int64    `json:"installationId"`
	PrivateKey     string   `json:"privateKey"`
	Callback       []string `json:"callback"`
}

func main() {
	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))
	if err := run(logger); err != nil {
		logger.Error("listener stopped", slog.String("error", err.Error()))
		os.Exit(1)
	}
}

func run(logger *slog.Logger) error {
	cfg, err := readConfig(os.Stdin)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	client, err := scaleset.NewClientWithGitHubApp(scaleset.ClientWithGitHubAppConfig{
		GitHubConfigURL: "https://github.com/" + cfg.Organization,
		GitHubAppAuth: scaleset.GitHubAppAuth{
			ClientID:       cfg.ClientID,
			InstallationID: cfg.InstallationID,
			PrivateKey:     cfg.PrivateKey,
		},
		SystemInfo: scaleset.SystemInfo{System: "homelab", Subsystem: "listener"},
	})
	if err != nil {
		return fmt.Errorf("scale set client: %w", err)
	}
	// The key has been handed to the client. Drop the copy this process read.
	cfg.PrivateKey = ""

	scaleSet, err := ensureScaleSet(ctx, client, cfg)
	if err != nil {
		return err
	}
	client.SetSystemInfo(scaleset.SystemInfo{
		System:     "homelab",
		Subsystem:  "listener",
		ScaleSetID: scaleSet.ID,
	})

	session, err := client.MessageSessionClient(ctx, scaleSet.ID, "homelab")
	if err != nil {
		return fmt.Errorf("message session: %w", err)
	}
	defer session.Close(context.Background())

	worker := &callback{argv: cfg.Callback, logger: logger}
	poll, err := listener.New(session, listener.Config{
		ScaleSetID: scaleSet.ID,
		MaxRunners: 0,
		Logger:     logger,
	})
	if err != nil {
		return fmt.Errorf("listener: %w", err)
	}
	scaler := &Scaler{
		min:    cfg.Min,
		limits: poll,
		host:   worker.host,
		apply:  worker.apply,
		mint: func(ctx context.Context, name string) (string, error) {
			jit, err := client.GenerateJitRunnerConfig(ctx, &scaleset.RunnerScaleSetJitRunnerSetting{Name: name}, scaleSet.ID)
			if err != nil {
				return "", err
			}
			return jit.EncodedJITConfig, nil
		},
		acquire: func(ctx context.Context, ids []int64) error {
			_, err := session.AcquireJobs(ctx, ids)
			return err
		},
		logger:       logger,
		lastAssigned: -1,
	}
	logger.Info("listening", slog.String("scaleSet", cfg.Name), slog.Int("id", scaleSet.ID))
	if err := poll.Run(ctx, scaler); err != nil && !errors.Is(err, context.Canceled) {
		return err
	}
	return nil
}

func readConfig(reader io.Reader) (config, error) {
	var cfg config
	raw, err := io.ReadAll(reader)
	if err != nil {
		return cfg, fmt.Errorf("read configuration: %w", err)
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return cfg, fmt.Errorf("read configuration: %w", err)
	}
	if cfg.Organization == "" || cfg.Name == "" || cfg.ClientID == "" || cfg.InstallationID == 0 || cfg.PrivateKey == "" {
		return cfg, errors.New("runner configuration is incomplete")
	}
	if len(cfg.Callback) == 0 {
		return cfg, errors.New("runner callback is missing")
	}
	return cfg, nil
}

func ensureScaleSet(ctx context.Context, client *scaleset.Client, cfg config) (*scaleset.RunnerScaleSet, error) {
	groupID := 1
	if cfg.Group != "" && cfg.Group != scaleset.DefaultRunnerGroup && cfg.Group != "Default" {
		group, err := client.GetRunnerGroupByName(ctx, cfg.Group)
		if err != nil {
			return nil, fmt.Errorf("runner group: %w", err)
		}
		groupID = group.ID
	}
	existing, err := client.GetRunnerScaleSet(ctx, groupID, cfg.Name)
	if err != nil {
		return nil, fmt.Errorf("read scale set: %w", err)
	}
	if existing != nil {
		return existing, nil
	}
	labels := make([]scaleset.Label, 0, len(cfg.Labels))
	for _, name := range cfg.Labels {
		labels = append(labels, scaleset.Label{Name: name})
	}
	created, err := client.CreateRunnerScaleSet(ctx, &scaleset.RunnerScaleSet{
		Name:          cfg.Name,
		RunnerGroupID: groupID,
		Labels:        labels,
		RunnerSetting: scaleset.RunnerSetting{DisableUpdate: true},
	})
	if err != nil {
		return nil, fmt.Errorf("create scale set: %w", err)
	}
	return created, nil
}

// callback is `homelab runners --host` and `--apply`. JIT config goes to
// --apply on stdin and is never an argument.
type callback struct {
	argv   []string
	logger *slog.Logger
}

func (c *callback) host(ctx context.Context) (hostView, error) {
	var view hostView
	if err := c.call(ctx, nil, &view, "--host", "--json"); err != nil {
		return view, err
	}
	return view, nil
}

func (c *callback) apply(ctx context.Context, body applyBody) error {
	var view hostView
	if err := c.call(ctx, body, &view, "--apply", "--json"); err != nil {
		return err
	}
	if !view.OK {
		if view.Code == "" {
			view.Code = "RUNNER_APPLY_FAILED"
		}
		return errors.New(view.Code)
	}
	return nil
}

func (c *callback) call(ctx context.Context, body any, dest *hostView, args ...string) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, c.argv[0], append(c.argv[1:], args...)...)
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = os.Stderr
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		cmd.Stdin = bytes.NewReader(raw)
	}
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("homelab runners: %w", err)
	}
	if err := json.Unmarshal(stdout.Bytes(), dest); err != nil {
		return errors.New("homelab runners: unreadable answer")
	}
	return nil
}
