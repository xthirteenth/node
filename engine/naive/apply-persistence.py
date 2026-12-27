#!/usr/bin/env python3
"""Apply a small, reviewed patch only to the pinned sing-box Linux source tree."""
from pathlib import Path
import shutil
import subprocess
import sys

root = Path(sys.argv[1]).resolve()
expected = "78b2e12fbdd85e6ec956647d6f79cf0bba85c6ba"
head = subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip()
if head != expected:
    raise SystemExit("Unexpected sing-box source revision")

base = root / "experimental" / "v2rayapi"

def replace_once(path, old, new):
    text = path.read_text()
    if text.count(old) != 1:
        raise SystemExit(f"Unexpected source shape: {path.name}")
    path.write_text(text.replace(old, new, 1))

stats = base / "stats.go"
replace_once(stats, "counters  map[string]*atomic.Int64", "counters  map[string]*atomic.Int64\n\tpersistence *aexvaStatsPersistence")
# GetStats returns exactly the persisted value, not the live counter.
replace_once(stats,
    "func (s *StatsService) GetStats(ctx context.Context, request *GetStatsRequest) (*GetStatsResponse, error) {",
    """func (s *StatsService) GetStats(ctx context.Context, request *GetStatsRequest) (*GetStatsResponse, error) {
    if s.persistence != nil {
        snapshot, err := s.persistence.snapshot(request.Reset_)
        if err != nil { return nil, err }
        value, loaded := snapshot[request.Name]
        if !loaded { return nil, E.New(request.Name, " not found.") }
        return &GetStatsResponse{Stat: &Stat{Name: request.Name, Value: value}}, nil
    }""")
# QueryStats retains upstream filtering behavior but iterates over a private copy
# of the durable snapshot for persistent engines. Never read a live counter
# after checkpoint: traffic may be arriving concurrently.
text = stats.read_text()
start = text.index("func (s *StatsService) QueryStats(")
end = text.index("func (s *StatsService) GetSysStats(", start)
body = text[start:end]
old = "\tvar response QueryStatsResponse\n\ts.access.Lock()\n\tdefer s.access.Unlock()"
if body.count(old) != 1 or body.count("range s.counters") != 3:
    raise SystemExit("Unexpected QueryStats source shape")
body = body.replace(old, """    var response QueryStatsResponse
    var counters map[string]*atomic.Int64
    if s.persistence != nil {
        snapshot, err := s.persistence.snapshot(request.Reset_)
        if err != nil { return nil, err }
        counters = make(map[string]*atomic.Int64, len(snapshot))
        for name, value := range snapshot {
            counter := &atomic.Int64{}
            counter.Store(value)
            counters[name] = counter
        }
    } else {
        s.access.Lock()
        defer s.access.Unlock()
        counters = s.counters
    }""", 1).replace("range s.counters", "range counters")
stats.write_text(text[:start] + body + text[end:])

server = base / "server.go"
replace_once(server, '"net/http"', '"net/http"\n\t"os"')
replace_once(server, "if statsService != nil {\n\t\tRegisterStatsServiceServer", """if statsService != nil {
        if path := os.Getenv("AEXVA_STATS_STATE_FILE"); path != "" {
            persistence, err := openAexvaStatsPersistence(statsService, path)
            if err != nil {
                return nil, err
            }
            statsService.persistence = persistence
        }
        RegisterStatsServiceServer""")
replace_once(server, "s.tcpListener = listener\n\tgo func()", """s.tcpListener = listener
    if s.statsService != nil && s.statsService.persistence != nil {
        s.statsService.persistence.start()
    }
    go func()""")
replace_once(server, """return common.Close(
		common.PtrOrNil(s.grpcServer),
		s.tcpListener,
	)""", """err := common.Close(
		common.PtrOrNil(s.grpcServer),
		s.tcpListener,
	)
    if s.statsService != nil && s.statsService.persistence != nil {
        err = errors.Join(err, s.statsService.persistence.close())
    }
    return err""")
shutil.copyfile(Path(__file__).with_name("aexva_stats_persistence_linux.go"), base / "aexva_stats_persistence_linux.go")

# Opt-in dynamic authorization; ordinary upstream Naive behavior remains unchanged.
naive = root / 'protocol' / 'naive' / 'inbound.go'
replace_once(naive, '"net/http"', '"net/http"\n\t"os"')
replace_once(naive, 'networkIsDefault: options.Network == ""', 'options: options,\n\t\tnetworkIsDefault: options.Network == ""')
replace_once(naive, 'authenticator    *auth.Authenticator', 'authenticator    *auth.Authenticator\n\taexva *aexvaAuthority')
replace_once(naive, 'if len(options.Users) == 0 {', '''if path := os.Getenv("AEXVA_NAIVE_CONTROL_SOCKET"); path != "" {
        if len(inbound.network) != 1 || (inbound.network[0] != N.NetworkTCP && inbound.network[0] != N.NetworkUDP) || len(options.Users) != 0 {
            return nil, E.New("dynamic Naive requires exactly one transport and empty static users")
        }
        inbound.aexva = newAexvaAuthority()
    }
    if len(options.Users) == 0 && inbound.aexva == nil {''')
replace_once(naive, 'if common.Contains(n.network, N.NetworkTCP) {', '''if n.aexva != nil {
        if err := n.aexva.start(os.Getenv("AEXVA_NAIVE_CONTROL_SOCKET")); err != nil {return err}
    }
    if common.Contains(n.network, N.NetworkTCP) {''')
replace_once(naive, 'func (n *Inbound) Close() error {\n\treturn common.Close(', '''func (n *Inbound) Close() error {
    if n.aexva != nil { _ = n.aexva.close() }
    return common.Close(''')
replace_once(naive, '''if authOk {
		authOk = n.authenticator.Verify(userName, password)
	}''', '''var session *aexvaSession
    if n.aexva != nil {
        if request.ProtoMajor != 2 && request.ProtoMajor != 3 {rejectHTTP(writer,http.StatusBadRequest);return}
        dynamicCtx, cancel := context.WithCancel(ctx)
        defer cancel()
        ctx = dynamicCtx
        if authOk { session, authOk = n.aexva.admit(userName,password,aexvaInterrupt(cancel,writer,request)) }
        if session != nil {defer n.aexva.release(session)}
    } else if authOk {authOk = n.authenticator.Verify(userName,password)}''')
replace_once(naive, '''n.newConnection(ctx, true, &naiveH2Conn{
			reader:        request.Body,
			writer:        writer,
			flusher:       writer.(http.Flusher),
			remoteAddress: source,
		}, userName, source, destination)''', '''var conn net.Conn = &naiveH2Conn{reader:request.Body,writer:writer,flusher:writer.(http.Flusher),remoteAddress:source}
        if session != nil { conn = &aexvaAuthorizedConn{Conn:conn,session:session} }
        n.newConnection(ctx,true,conn,userName,source,destination)''')
shutil.copyfile(Path(__file__).with_name('aexva_dynamic_users_linux.go'), naive.with_name('aexva_dynamic_users_linux.go'))
# Dynamic Naive users are authenticated by the private authority. Count each
# authenticated user, including ones added after startup, only in persistent mode.
text = stats.read_text()
old = 'countUser := user != "" && s.users[user]'
if text.count(old) != 2: raise SystemExit('Unexpected dynamic-user stats shape')
stats.write_text(text.replace(old, 'countUser := user != "" && (s.users[user] || (s.persistence != nil && metadata.InboundType == "naive"))'))
