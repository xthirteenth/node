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
for method, request, response in (
    ("GetStats", "GetStatsRequest", "GetStatsResponse"),
    ("QueryStats", "QueryStatsRequest", "QueryStatsResponse"),
):
    signature = f"func (s *StatsService) {method}(ctx context.Context, request *{request}) (*{response}, error) {{"
    replace_once(stats, signature, signature + """
    if s.persistence != nil {
        if err := s.persistence.check(request.Reset_); err != nil {
            return nil, err
        }
    }
""")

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
