#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
ip=${1:?Usage: install.sh PUBLIC_IPV4 DATA_PORT [CONTROL_PORT]}
data=${2:?Data port required}
control=${3:-9443}
[[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$data" =~ ^[0-9]{4,5}$ && "$control" =~ ^[0-9]{4,5}$ ]]
(( 10#$data >= 1024 && 10#$data <= 65535 && 10#$control >= 1024 && 10#$control <= 65535 && 10#$data != 10#$control ))
if [[ -e .env || -e state ]]; then echo 'Existing relay; refusing to overwrite credentials' >&2; exit 1; fi
mkdir -m 700 state
openssl rand -hex 32 > state/password
openssl req -x509 -newkey rsa:3072 -nodes -days 365 -subj "/CN=$ip" -addext "subjectAltName=IP:$ip" -keyout state/key.pem -out state/cert.pem
printf 'RELAY_DATA_PORT=%s\nRELAY_CONTROL_PORT=%s\nRELAY_USER=aexva\n' "$data" "$control" > .env
docker compose -f compose.yml up -d
printf 'Entry IP: %s\nControl port: %s\nData port: %s\nUsername: aexva\nPassword: ' "$ip" "$control" "$data"
cat state/password
cat state/cert.pem
