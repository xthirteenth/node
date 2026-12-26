package v2rayapi

// AEXVA's optional Linux-only cumulative statistics checkpoint.
// State contains counters only, never proxy credentials or client destinations.
import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type aexvaStatsDiskState struct {
	Version  int              `json:"version"`
	Counters map[string]int64 `json:"counters"`
}

type aexvaStatsPersistence struct {
	service  *StatsService
	path     string
	lock     *os.File
	stop     chan struct{}
	done     chan struct{}
	started  bool
	mu       sync.Mutex
	lastErr  error
	lastState map[string]int64
}

func openAexvaStatsPersistence(s *StatsService, path string) (*aexvaStatsPersistence, error) {
	if !filepath.IsAbs(path) {
		return nil, errors.New("AEXVA stats path must be absolute")
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	info, err := os.Stat(dir)
	if err != nil {
		return nil, err
	}
	if info.Mode().Perm()&0077 != 0 {
		return nil, errors.New("AEXVA stats directory must be private")
	}
	lock, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, fmt.Errorf("AEXVA stats file is already in use: %w", err)
	}
	p := &aexvaStatsPersistence{
		service: s, path: path, lock: lock,
		stop: make(chan struct{}), done: make(chan struct{}),
	}
	if err := p.restore(); err != nil {
		lock.Close()
		return nil, err
	}
	// Fail startup if durable storage is unavailable; never silently start from zero.
	if err := p.flush(); err != nil {
		lock.Close()
		return nil, err
	}
	return p, nil
}

func (p *aexvaStatsPersistence) restore() error {
	raw, err := os.ReadFile(p.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var state aexvaStatsDiskState
	if err := json.Unmarshal(raw, &state); err != nil {
		return fmt.Errorf("invalid AEXVA stats checkpoint: %w", err)
	}
	if state.Version != 1 || state.Counters == nil {
		return errors.New("unsupported AEXVA stats checkpoint")
	}
	for name, count := range state.Counters {
		if name == "" || count < 0 {
			return errors.New("invalid AEXVA stats counter")
		}
	}
	for name, count := range state.Counters {
		counter := &atomic.Int64{}
		counter.Store(count)
		p.service.counters[name] = counter
	}
	return nil
}

func (p *aexvaStatsPersistence) flush() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.flushLocked()
}

// Only expose counters that have reached durable storage. Otherwise a consumer
// may acknowledge a value newer than the last checkpoint, then observe a
// counter regression if the process is killed before the next timer tick.
func (p *aexvaStatsPersistence) snapshot(reset bool) (map[string]int64, error) {
	if reset {
		return nil, errors.New("AEXVA persistent statistics are cumulative; reset is disabled")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.flushLocked(); err != nil {
		return nil, fmt.Errorf("AEXVA stats checkpoint unavailable: %w", err)
	}
	return maps.Clone(p.lastState), nil
}

func (p *aexvaStatsPersistence) flushLocked() error {
	s := p.service
	s.access.Lock()
	state := aexvaStatsDiskState{Version: 1, Counters: make(map[string]int64, len(s.counters))}
	for name, counter := range s.counters {
		state.Counters[name] = counter.Load()
	}
	s.access.Unlock()
	if p.lastErr == nil && p.lastState != nil && maps.Equal(p.lastState, state.Counters) {
		return nil
	}
	p.lastErr = writeAexvaStatsCheckpoint(p.path, state)
	if p.lastErr == nil {
		p.lastState = state.Counters
	}
	return p.lastErr
}

func writeAexvaStatsCheckpoint(path string, state aexvaStatsDiskState) error {
	dir := filepath.Dir(path)
	file, err := os.CreateTemp(dir, ".stats-checkpoint-*")
	if err != nil {
		return err
	}
	name := file.Name()
	defer os.Remove(name)
	defer file.Close()
	if err = json.NewEncoder(file).Encode(state); err != nil {
		return err
	}
	if err = file.Sync(); err != nil {
		return err
	}
	if err = file.Close(); err != nil {
		return err
	}
	if err = os.Rename(name, path); err != nil {
		return err
	}
	directory, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer directory.Close()
	return directory.Sync()
}

func (p *aexvaStatsPersistence) start() {
	p.started = true
	go func() {
		defer close(p.done)
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				// Expose any write failure via the stats RPC instead of losing it silently.
				_ = p.flush()
			case <-p.stop:
				return
			}
		}
	}()
}

func (p *aexvaStatsPersistence) close() error {
	if p.started {
		close(p.stop)
		<-p.done
	}
	// The Box closes inbounds, outbounds and connections before internal services.
	err := p.flush()
	return errors.Join(err, p.lock.Close())
}
