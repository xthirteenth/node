#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
ip=${1:?Usage: install-v2.sh ENTRY_IPV4 EXIT_OR_WG_IPV4 TCP:8443,TCP:8444,UDP:8444 [CONTROL_PORT] [EXIT_PORTS]}
target=${2:?Exit IPv4 or configured WireGuard peer IPv4 required}
ports=${3:?Comma-separated public listener ports required}
control=${4:-9443}
exitports=${5:-$ports}
ipv4() { local a b c d; [[ "$1" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 1; IFS=. read -r a b c d <<< "$1"; ((10#$a <= 255 && 10#$b <= 255 && 10#$c <= 255 && 10#$d <= 255)); }
ipv4 "$ip"; ipv4 "$target"; [[ "$ip" != "$target" ]];
[[ "$control" =~ ^[0-9]{4,5}$ ]]; (( 10#$control >= 1024 && 10#$control <= 65535 ));
IFS=, read -ra list <<< "$ports"
(( ${#list[@]} >= 1 && ${#list[@]} <= 64 )); declare -A seen
for binding in "${list[@]}"; do
    [[ "$binding" =~ ^(TCP|UDP):([1-9][0-9]{0,4})$ ]]; port=${BASH_REMATCH[2]}; (( port <= 65535 && port != 10#$control ));
    [[ ! ${seen[$binding]+yes} ]]; seen[$binding]=1
done
unset seen; declare -A seen
IFS=, read -ra list <<< "$exitports"
(( ${#list[@]} >= 1 && ${#list[@]} <= 64 ));
for binding in "${list[@]}"; do
    [[ "$binding" =~ ^(TCP|UDP):([1-9][0-9]{0,4})$ ]]; port=${BASH_REMATCH[2]}; (( port <= 65535 ));
    [[ ! ${seen[$binding]+yes} ]]; seen[$binding]=1
done
if [[ -e .env-v2 || -e state-v2 ]]; then echo 'Existing relay v2; refusing to overwrite credentials' >&2; exit 1; fi
mkdir -m 700 state-v2
openssl rand -hex 32 > state-v2/token
openssl req -x509 -newkey rsa:3072 -nodes -days 365 -subj "/CN=$ip" -addext "subjectAltName=IP:$ip" -keyout state-v2/key.pem -out state-v2/cert.pem
printf 'RELAY_BIND_ADDRESS=%s\nRELAY_TARGET_ADDRESS=%s\nRELAY_PORTS=%s\nRELAY_CONTROL_PORT=%s\nRELAY_EXIT_PORTS=%s\n' "$ip" "$target" "$ports" "$control" "$exitports" > .env-v2
docker compose --env-file .env-v2 -p aexva-relay-v2 -f compose-v2.yml up -d
printf 'Keep the control port restricted to the panel IP.\nEntry IP: %s\nTarget: %s\nControl port: %s\nToken (secret): ' "$ip" "$target" "$control"
cat state-v2/token
printf 'Public management TLS certificate:\n'; cat state-v2/cert.pem
