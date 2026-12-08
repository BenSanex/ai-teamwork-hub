// octopus-node: the arm of a Workhub octopus hub. It dials out to the hub, long-polls for
// commands, checks each against its own local policy, runs it, and posts the result back.
//
//	octopus-node pair --hub http://127.0.0.1:7795 --code ABCDE23456 --name lab1
//	octopus-node policy --mode allowlist --allow hostname --allow "Get-Service"
//	octopus-node run
//
// State lives in --config-dir (or OCTOPUS_NODE_DIR; default %LOCALAPPDATA%\octopus-node on
// Windows, ~/.config/octopus-node elsewhere):
// credentials.json (hub URL, node id, secret), policy.json, octopus-node.log. The dir is
// restricted to the current user before the secret is written.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const version = "0.1.0"

// exitRefused is the exit code of `run` when the hub refuses the node's secret (revoked).
const exitRefused = 3

type Credentials struct {
	Hub    string `json:"hub"`
	NodeID string `json:"nodeId"`
	Secret string `json:"secret"`
	Name   string `json:"name"`
}

type paths struct{ dir, creds, policy, log string }

func configPaths(dir string) (paths, error) {
	if dir == "" {
		dir = os.Getenv("OCTOPUS_NODE_DIR")
	}
	if dir == "" {
		// Local, not roaming, AppData on Windows: a roaming profile would copy the secret to a share.
		base := os.Getenv("LOCALAPPDATA")
		if runtime.GOOS != "windows" || base == "" {
			var err error
			if base, err = os.UserConfigDir(); err != nil {
				return paths{}, err
			}
		}
		dir = filepath.Join(base, "octopus-node")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return paths{}, err
	}
	return paths{abs, filepath.Join(abs, "credentials.json"), filepath.Join(abs, "policy.json"), filepath.Join(abs, "octopus-node.log")}, nil
}

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	var err error
	code := 0
	switch os.Args[1] {
	case "pair":
		err = cmdPair(os.Args[2:])
	case "run":
		code, err = cmdRun(os.Args[2:])
	case "policy":
		err = cmdPolicy(os.Args[2:])
	case "status":
		err = cmdStatus(os.Args[2:])
	case "version":
		fmt.Println(version)
	case "-h", "--help", "help":
		usage()
	default:
		usage()
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "octopus-node:", err)
		if code == 0 {
			code = 1
		}
	}
	os.Exit(code)
}

func usage() {
	fmt.Fprint(os.Stderr, `usage:
  octopus-node pair --hub <url> --code <code> --name <name> [--config-dir <dir>]
  octopus-node run [--config-dir <dir>]
  octopus-node policy [--mode full|allowlist] [--allow <prefix>]... [--clear] [--config-dir <dir>]
  octopus-node status [--config-dir <dir>]

An allowlist entry allows any arguments after it. Never allow a shell, an interpreter, or a tool
with an exec option (powershell, cmd, python, git, find, tar, Invoke-Command, Start-Process).
`)
}

type multi []string

func (m *multi) String() string     { return strings.Join(*m, ",") }
func (m *multi) Set(v string) error { *m = append(*m, v); return nil }

func cmdPair(args []string) error {
	fs := flag.NewFlagSet("pair", flag.ContinueOnError)
	hub := fs.String("hub", "", "hub URL, e.g. http://127.0.0.1:7795")
	code := fs.String("code", "", "one-time pairing code from octopus_pair")
	name := fs.String("name", "", "name to register as")
	dir := fs.String("config-dir", "", "state directory")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *hub == "" || *code == "" || *name == "" {
		return errors.New("--hub, --code and --name are required")
	}
	u, err := url.Parse(*hub)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return fmt.Errorf("--hub must be an http(s) URL, got %q", *hub)
	}
	hubURL := strings.TrimRight(u.String(), "/")
	p, err := configPaths(*dir)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(p.dir, 0o700); err != nil {
		return err
	}
	if err := restrictToUser(p.dir, true); err != nil {
		return fmt.Errorf("could not restrict %s to the current user: %w", p.dir, err)
	}

	host, _ := os.Hostname()
	var out struct {
		NodeID string `json:"nodeId"`
		Secret string `json:"secret"`
		Error  string `json:"error"`
	}
	status, err := postJSON(hubURL+"/octopus/v1/pair", "", map[string]string{"code": *code, "name": *name, "os": osLabel(), "hostname": host}, &out, 20*time.Second)
	if err != nil {
		return err
	}
	if status != 200 {
		return fmt.Errorf("hub refused pairing (%d): %s", status, out.Error)
	}
	creds := Credentials{Hub: hubURL, NodeID: out.NodeID, Secret: out.Secret, Name: *name}
	if err := writePrivate(p.creds, creds); err != nil {
		return err
	}
	if _, err := os.Stat(p.policy); errors.Is(err, os.ErrNotExist) {
		if err := writePrivate(p.policy, defaultPolicy()); err != nil {
			return err
		}
	}
	fmt.Printf("paired as %s (node id %s); credentials in %s\n", *name, out.NodeID, p.creds)
	pol, _ := loadPolicy(p.policy)
	fmt.Printf("policy: %s, %d allowlist entries. Nothing runs until the policy allows it.\n", pol.Mode, len(pol.Allowlist))
	if u.Scheme == "http" && !isLoopbackHost(u.Hostname()) {
		fmt.Println("warning: plain HTTP to a non-loopback hub; use it only on a trusted network")
	}
	return nil
}

func writePrivate(path string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(data, '\n'), 0o600); err != nil {
		return err
	}
	if err := restrictToUser(tmp, false); err != nil {
		os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}

func cmdPolicy(args []string) error {
	fs := flag.NewFlagSet("policy", flag.ContinueOnError)
	mode := fs.String("mode", "", "full or allowlist")
	var allow multi
	fs.Var(&allow, "allow", "add an allowlist prefix (repeatable)")
	clear := fs.Bool("clear", false, "empty the allowlist")
	dir := fs.String("config-dir", "", "state directory")
	if err := fs.Parse(args); err != nil {
		return err
	}
	p, err := configPaths(*dir)
	if err != nil {
		return err
	}
	pol, err := loadPolicy(p.policy)
	if err != nil {
		return err
	}
	changed := false
	if *mode != "" {
		if *mode != ModeFull && *mode != ModeAllowlist {
			return fmt.Errorf("--mode must be full or allowlist")
		}
		pol.Mode = *mode
		changed = true
	}
	if *clear {
		pol.Allowlist = []string{}
		changed = true
	}
	for _, a := range allow {
		if a = strings.TrimSpace(a); a != "" {
			pol.Allowlist = append(pol.Allowlist, a)
			changed = true
		}
	}
	if changed {
		if err := os.MkdirAll(p.dir, 0o700); err != nil {
			return err
		}
		if err := writePrivate(p.policy, pol); err != nil {
			return err
		}
	}
	fmt.Printf("mode: %s\n", pol.Mode)
	for _, a := range pol.Allowlist {
		fmt.Printf("allow: %s\n", a)
	}
	return nil
}

func cmdStatus(args []string) error {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	dir := fs.String("config-dir", "", "state directory")
	if err := fs.Parse(args); err != nil {
		return err
	}
	p, err := configPaths(*dir)
	if err != nil {
		return err
	}
	creds, err := loadCreds(p.creds)
	if err != nil {
		return err
	}
	pol, err := loadPolicy(p.policy)
	if err != nil {
		return err
	}
	fmt.Printf("name: %s\nnode id: %s\nhub: %s\nmode: %s\nallowlist: %d entries\nconfig: %s\n", creds.Name, creds.NodeID, creds.Hub, pol.Mode, len(pol.Allowlist), p.dir)
	return nil
}

func loadCreds(path string) (Credentials, error) {
	var c Credentials
	data, err := os.ReadFile(path)
	if err != nil {
		return c, fmt.Errorf("not paired (%v); run octopus-node pair first", err)
	}
	if err := json.Unmarshal(data, &c); err != nil {
		return c, fmt.Errorf("credentials.json: %w", err)
	}
	if c.Hub == "" || c.NodeID == "" || c.Secret == "" {
		return c, errors.New("credentials.json is incomplete; pair again")
	}
	return c, nil
}

type job struct {
	ID             string `json:"id"`
	Command        string `json:"command"`
	Cwd            string `json:"cwd"`
	TimeoutMs      int64  `json:"timeoutMs"`
	MaxOutputBytes int    `json:"maxOutputBytes"`
}

const maxConcurrentJobs = 4

func cmdRun(args []string) (int, error) {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	dir := fs.String("config-dir", "", "state directory")
	if err := fs.Parse(args); err != nil {
		return 2, err
	}
	p, err := configPaths(*dir)
	if err != nil {
		return 1, err
	}
	creds, err := loadCreds(p.creds)
	if err != nil {
		return 1, err
	}
	logger := newCmdLog(p.log)
	auth := "Bearer " + creds.NodeID + "." + creds.Secret
	host, _ := os.Hostname()
	running := &runningSet{ids: map[string]bool{}}

	fmt.Printf("octopus-node %s: %s -> %s\n", version, creds.Name, creds.Hub)
	backoff := time.Second
	connected := false
	for {
		pol, perr := loadPolicy(p.policy)
		mode := pol.Mode
		if perr != nil {
			mode = "broken-policy"
		}
		var out struct {
			Jobs  []job  `json:"jobs"`
			Error string `json:"error"`
		}
		// running lets the hub fail a job it handed out that this node never received.
		body := map[string]any{"os": osLabel(), "hostname": host, "mode": mode, "version": version, "running": running.list()}
		status, err := postJSON(creds.Hub+"/octopus/v1/poll", auth, body, &out, 60*time.Second)
		if err == nil && status == 401 {
			// On Windows, exiting also kills running jobs: their kill-on-close job objects close with
			// the process. On Unix their process groups keep running.
			logger.event("refused", "hub refused this node's secret (revoked or re-paired)")
			return exitRefused, errors.New("hub refused this node's secret (revoked?); pair again")
		}
		if err != nil || status != 200 {
			if connected {
				fmt.Fprintf(os.Stderr, "lost hub: %v (status %d)\n", err, status)
				connected = false
			}
			// Jittered exponential backoff, capped at 60 s.
			time.Sleep(backoff/2 + time.Duration(rand.Int64N(int64(backoff/2)+1)))
			backoff = min(backoff*2, 60*time.Second)
			continue
		}
		if !connected {
			fmt.Println("connected")
			connected = true
		}
		backoff = time.Second
		for _, j := range out.Jobs {
			if !running.add(j.ID) {
				// Never block the poll loop: a busy node answers at once instead. The id stays listed
				// until the refusal lands, so the hub does not read it as a lost job.
				running.track(j.ID)
				go func(id string) {
					defer running.remove(id)
					postResult(creds, auth, map[string]any{"jobId": id, "refused": fmt.Sprintf("node busy (%d jobs running)", maxConcurrentJobs)})
				}(j.ID)
				logger.job(j, "refused", "busy", nil)
				continue
			}
			go func(j job) {
				defer running.remove(j.ID)
				handleJob(creds, auth, p, j, logger)
			}(j)
		}
	}
}

func handleJob(creds Credentials, auth string, p paths, j job, logger *cmdLog) {
	result := map[string]any{"jobId": j.ID}
	pol, err := loadPolicy(p.policy)
	if err == nil {
		err = pol.Check(j.Command)
	}
	if err != nil {
		result["refused"] = err.Error()
		logger.job(j, "refused", err.Error(), nil)
	} else {
		timeout := time.Duration(j.TimeoutMs) * time.Millisecond
		r := Run(j.Command, j.Cwd, timeout, j.MaxOutputBytes)
		result["stdout"] = r.Stdout
		result["stderr"] = r.Stderr
		result["exitCode"] = r.ExitCode
		result["durationMs"] = r.DurationMs
		result["timedOut"] = r.TimedOut
		result["truncated"] = r.Truncated
		if r.Error != "" {
			result["error"] = r.Error
		}
		logger.job(j, "ran", r.Error, &r)
	}
	postResult(creds, auth, result)
}

func postResult(creds Credentials, auth string, result map[string]any) {
	for attempt := 0; attempt < 5; attempt++ {
		status, err := postJSON(creds.Hub+"/octopus/v1/result", auth, result, nil, 30*time.Second)
		if err == nil && (status == 200 || status == 404 || status == 401) {
			return // 404: the hub gave up on the job; 401: revoked
		}
		time.Sleep(time.Duration(attempt+1) * 2 * time.Second)
	}
}

func postJSON(u, auth string, body any, out any, timeout time.Duration) (int, error) {
	data, err := json.Marshal(body)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequest("POST", u, bytes.NewReader(data))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	if auth != "" {
		req.Header.Set("Authorization", auth)
	}
	client := &http.Client{
		Timeout: timeout,
		// Never follow a redirect: it would carry the secret somewhere else.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return resp.StatusCode, err
	}
	if out != nil && len(raw) > 0 {
		_ = json.Unmarshal(raw, out)
	}
	return resp.StatusCode, nil
}

func osLabel() string {
	return runtime.GOOS + "/" + runtime.GOARCH
}

func isLoopbackHost(h string) bool {
	return h == "localhost" || h == "::1" || strings.HasPrefix(h, "127.")
}

type runningSet struct {
	mu  sync.Mutex
	ids map[string]bool
}

// add reserves a slot for a job that will run; false when maxConcurrentJobs are running.
func (s *runningSet) add(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.slots() >= maxConcurrentJobs {
		return false
	}
	s.ids[id] = true
	return true
}

// track lists a job that is being refused without taking a slot.
func (s *runningSet) track(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ids[id] = false
}

func (s *runningSet) slots() int {
	n := 0
	for _, runs := range s.ids {
		if runs {
			n++
		}
	}
	return n
}

func (s *runningSet) remove(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.ids, id)
}

func (s *runningSet) list() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]string, 0, len(s.ids))
	for id := range s.ids {
		out = append(out, id)
	}
	return out
}

// cmdLog appends one JSON line per job: what ran, where, and how it ended. Output is not logged.
type cmdLog struct {
	mu   sync.Mutex
	path string
}

const maxLogBytes = 5 << 20

func newCmdLog(path string) *cmdLog { return &cmdLog{path: path} }

func (l *cmdLog) write(entry map[string]any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	entry["t"] = time.Now().UTC().Format(time.RFC3339)
	line, _ := json.Marshal(entry)
	if st, err := os.Stat(l.path); err == nil && st.Size() > maxLogBytes {
		_ = os.Rename(l.path, l.path+".1")
	}
	f, err := os.OpenFile(l.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		fmt.Fprintln(os.Stderr, "log:", err)
		return
	}
	defer f.Close()
	_, _ = f.Write(append(line, '\n'))
}

func (l *cmdLog) event(kind, msg string) {
	l.write(map[string]any{"event": kind, "msg": msg})
}

func (l *cmdLog) job(j job, verdict, detail string, r *RunResult) {
	e := map[string]any{"event": "job", "job": j.ID, "command": j.Command, "cwd": j.Cwd, "verdict": verdict}
	if detail != "" {
		e["detail"] = detail
	}
	if r != nil {
		e["exitCode"] = r.ExitCode
		e["durationMs"] = r.DurationMs
		e["timedOut"] = r.TimedOut
		e["truncated"] = r.Truncated
	}
	l.write(e)
	fmt.Printf("%s %s: %s\n", time.Now().Format("15:04:05"), verdict, j.Command)
}
