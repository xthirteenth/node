#!/usr/bin/env bash
# Run only on the dedicated entry server. The panel supplies a scoped, expiring plan.
set -euo pipefail
umask 077
die() { printf 'AEXVA relay: %s\n' "$*" >&2; exit 1; }
[[ $(id -u) == 0 ]] || die 'Run with sudo/root.'
[[ $# == 3 ]] || die 'Copy the complete installer command from the AEXVA panel.'
encoded=$1
panel=$2
revision=$3
[[ "$revision" =~ ^[0-9a-f]{40}$ ]] || die 'Invalid installer revision.'
[[ "$panel" =~ ^https://[a-zA-Z0-9.-]+(:[0-9]{1,5})?$ ]] || die 'Panel must use HTTPS.'
[[ "${#encoded}" -le 16384 ]] || die 'Invalid plan.'
dir=/opt/aexva-relay-v2
[[ ! -e "$dir/.env-v2" && ! -e "$dir/state-v2" ]] || die 'Existing relay; refusing to overwrite its credentials.'
if command -v docker >/dev/null && docker ps -a --filter label=com.docker.compose.project=aexva-relay-v2 --format '{{.ID}}' | grep -q .; then
    die 'Existing relay v2 container; stop and migrate it explicitly first.'
fi
command -v apt-get >/dev/null || die 'Automatic installation supports Debian/Ubuntu.'
export DEBIAN_FRONTEND=noninteractive
packages=(ca-certificates curl openssl iproute2 python3)
if ! command -v docker >/dev/null; then packages+=(docker.io); fi
if ! docker compose version >/dev/null 2>&1; then
    apt-get update
    if apt-cache show docker-compose-v2 >/dev/null 2>&1; then
        packages+=(docker-compose-v2)
    elif apt-cache show docker-compose-plugin >/dev/null 2>&1; then
        packages+=(docker-compose-plugin)
    else
        die 'Docker Compose v2 package unavailable; install a supported Docker distribution first.'
    fi
fi
apt-get update
apt-get install -y "${packages[@]}"
if command -v systemctl >/dev/null; then systemctl enable --now docker; fi
docker info >/dev/null
docker compose version >/dev/null
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
printf '%s' "$encoded" | base64 -d > "$tmp/plan.json"
# Validate again on the entry machine before opening any sockets or changing firewall.
python3 - "$tmp/plan.json" > "$tmp/validated" <<'PY'
import ipaddress,json,sys
p=json.load(open(sys.argv[1]))
entry=ipaddress.IPv4Address(p['entryAddress'])
target=ipaddress.IPv4Address(p['targetAddress'])
panel=ipaddress.IPv4Address(p['panelSourceIp'])
assert entry.is_global and panel.is_global and entry!=target
assert target.is_global or target.is_private
assert isinstance(p['controlPort'],int) and 1024<=p['controlPort']<=65535
assert isinstance(p['ticket'],str) and len(p['ticket'])==43 and p['ticket'].replace('-','').replace('_','').isalnum()
ports=p['routes']
assert 1<=len(ports)<=64
listeners=set(); exits=set()
for r in ports:
    proto=r['protocol']
    assert proto in ('TCP','UDP')
    a,b=r['entryPort'],r['exitPort']
    assert type(a) is int and type(b) is int and 1<=a<=65535 and 1<=b<=65535 and a!=p['controlPort']
    assert (proto,a) not in listeners and (proto,b) not in exits
    listeners.add((proto,a)); exits.add((proto,b))
for v in (str(entry),str(target),str(panel),str(p['controlPort']),
          ','.join(f'{r["protocol"]}:{r["entryPort"]}' for r in ports),
          ','.join(f'{r["protocol"]}:{r["exitPort"]}' for r in ports)):
    print(v)
PY
mapfile -t v < "$tmp/validated"
entry=${v[0]} target=${v[1]} panel_ip=${v[2]} control=${v[3]} ports=${v[4]} exitports=${v[5]}
# The plan must name an IP assigned to this server; NAT deployments require manual v2 setup.
ip -o -4 addr show | awk '{sub(/\/.*/, "", $4); print $4}' | grep -Fxq "$entry" || die "Entry IP $entry is not assigned to this server."
# Never kill services that already use a required port.
IFS=, read -ra bindings <<< "$ports,TCP:$control"
for binding in "${bindings[@]}"; do
    protocol=${binding%:*}; port=${binding#*:}
    if [[ "$protocol" == TCP ]]; then flag=-ltn; else flag=-lun; fi
    if ss "$flag"H "sport = :$port" | grep -q .; then die "$binding is already occupied; no service has been stopped."; fi
done
mkdir -p "$dir"
cd "$dir"
base="https://raw.githubusercontent.com/xthirteenth/node/$revision/relay"
for file in relay-v2.mjs compose-v2.yml; do curl --fail --silent --show-error --proto '=https' --tlsv1.2 "$base/$file" -o "$tmp/$file"; done
install -m 644 "$tmp/relay-v2.mjs" "$tmp/compose-v2.yml" "$dir/"
mkdir -m 700 state-v2
openssl rand -hex 32 > state-v2/token
openssl req -x509 -newkey rsa:3072 -nodes -days 365 -subj "/CN=$entry" -addext "subjectAltName=IP:$entry" -keyout state-v2/key.pem -out state-v2/cert.pem >/dev/null 2>&1
printf 'RELAY_BIND_ADDRESS=%s\nRELAY_TARGET_ADDRESS=%s\nRELAY_PORTS=%s\nRELAY_CONTROL_PORT=%s\nRELAY_EXIT_PORTS=%s\nRELAY_CONTROL_ALLOWED_IPV4=%s\n' "$entry" "$target" "$ports" "$control" "$exitports" "$panel_ip" > .env-v2
compose=(docker compose --env-file .env-v2 -p aexva-relay-v2 -f compose-v2.yml)
"${compose[@]}" config --quiet
"${compose[@]}" up -d
# Wait for certificate-pinned local HTTPS listener. The source-IP restriction rejects
# local requests, so check the TLS handshake only and never bypass verification.
ready=false
for attempt in {1..20}; do
    if curl --silent --show-error --connect-timeout 2 --max-time 3 --cacert state-v2/cert.pem "https://$entry:$control/v2/routes" -o /dev/null 2>/dev/null; then ready=true; break; fi
    sleep 1
done
[[ "$ready" == true ]] || die 'Relay failed its local TLS readiness check. Inspect docker compose logs.'
# Only touch active UFW, never enable a new firewall or change SSH/default policies.
if command -v ufw >/dev/null && LC_ALL=C ufw status | grep -q '^Status: active'; then
    for binding in "${bindings[@]}"; do
        protocol=${binding%:*}; port=${binding#*:}
        [[ "$port" == "$control" ]] && continue
        ufw allow "$port/${protocol,,}" comment 'AEXVA relay data' >/dev/null
    done
    ufw allow from "$panel_ip" to "$entry" port "$control" proto tcp comment 'AEXVA relay management' >/dev/null
fi
# The scoped ticket is used once, over HTTPS, and is never written to the relay config.
python3 - "$tmp/plan.json" state-v2/token state-v2/cert.pem <<'PY' > "$tmp/claim.json"
import json,sys
p=json.load(open(sys.argv[1]))
print(json.dumps({'ticket':p['ticket'],'token':open(sys.argv[2]).read().strip(),'certificate':open(sys.argv[3]).read()}))
PY
if ! curl --fail --silent --show-error --proto '=https' --tlsv1.2 --max-time 30 -H 'Content-Type: application/json' --data-binary @"$tmp/claim.json" "$panel/api/metadata/aexva-relay-claim" -o "$tmp/result.json"; then
    die 'Registration failed. Relay configured, but not published. Check provider firewall and panel; do not rerun or overwrite credentials.'
fi
python3 - "$tmp/result.json" <<'PY'
import json,sys
assert json.load(open(sys.argv[1])).get('response',{}).get('ok') is True
PY
printf 'AEXVA relay installed and registered. Entry: %s; target: %s; ports: %s\n' "$entry" "$target" "$ports"
