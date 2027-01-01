# AEXVA Relay v2 (node-level cascade)

A single entry instance serves one exit node UUID and an explicit allowlist of TCP/UDP listeners and exit ports. It forwards opaque protocol traffic: VLESS REALITY and XHTTP, Mieru TCP/UDP, Naive HTTPS/HTTP3. Authentication, subscription squads and byte accounting remain on the exit node. The relay does not terminate client TLS and does not store subscriber credentials. It does not preserve the client source IP at the exit; review IP-based limits and logs accordingly.

## Install on a dedicated entry VPS

Requires Docker Compose and OpenSSL. Run from the `relay/` directory. Example numbers below are illustrative and must match the node's published host ports:

```bash
sudo bash install-v2.sh ENTRY_PUBLIC_IPV4 EXIT_PUBLIC_IPV4 \
  TCP:8443,TCP:8444,TCP:8445,TCP:8446,UDP:8446 9443 \
  TCP:18443,TCP:18444,TCP:18445,TCP:18446,UDP:18446
```

The fourth argument is the management port; the fifth is the allowlist of exit ports (defaults to the same ports as the public listeners). Explicitly open only configured listeners on the entry and restrict management TCP to the panel IP. Do not copy the token or private key into Git. The installer generates a fresh 256-bit bearer token and a self-signed HTTPS management certificate with the entry IPv4 as SAN; copy the token and **public** PEM certificate into the node's cascade form. The panel verifies that certificate and does not save the token in metadata. After saving, the relay pins itself to that node UUID.

In node details enable cascade and add each mapping. Choose `Cascade only` to replace published direct endpoints or `Direct and cascade` to add both. VLESS keeps the original TLS SNI/REALITY and XHTTP settings. Cascaded VLESS/Naive use the standard generator rather than arbitrary host mapper or Xray JSON overrides, which could override the entry endpoint. Mieru extra bindings are advertised only for mapped ports. For Naive enter a DNS hostname pointing at the entry IP and ensure the actual exit TLS certificate covers that name; the relay cannot manufacture a valid certificate for it. Naive H3 requires the UDP mapping. Multi-node hosts must be unambiguously linked to the selected node; otherwise cascade-only publishing is withheld.

## Private inter-server transport (optional)

If the entry and exit already have a working WireGuard tunnel, use the exit peer IPv4 as the installer target instead of its public IP, and enter the same private RFC1918 IPv4 in the panel. The exit listener must be reachable over that interface. The Relay API cannot alter the installed target address or allowed ports. WireGuard itself is not automatically provisioned by this installer. Do not expose a management port publicly or replace the server default route. A relay does not change the protocol used on the client-to-entry leg.

## Disable and rollback

Turning off cascade in the panel restores direct endpoints for future subscriptions. It does **not** close the relay or invalidate profiles cached by clients. To stop the entry service, use `docker compose --env-file .env-v2 -p aexva-relay-v2 -f compose-v2.yml stop` on that relay. User or squad revocation is still enforced on the exit. A changed node address invalidates the published cascade mappings until reprovisioned. The legacy one-port v1 relay remains supported as a separate deployment. This release requires an explicit entry VPS and real end-to-end testing before production rollout.

Run the isolated tests: `node --test relay/relay-v2.test.mjs` from repository root (Node 24 and OpenSSL).

## Panel-generated automatic installer

The panel will generate a unique, expiring enrollment plan for the selected exit
node and a command pinned to a relay source revision. Run it on a dedicated
Debian/Ubuntu entry VPS with the selected public IPv4 assigned locally.
The installer installs Docker Compose v2 if needed, validates the configured TCP
and UDP port allowlists, refuses existing deployments and occupied sockets,
creates a management token and certificate, starts the relay, restricts management
to the panel's IPv4, and claims the enrollment. It does not accept a generic
admin token, discover unrelated ports, enable a disabled firewall, or stop
unrelated services. Provider firewalls must allow the listed data ports and
management from the panel's IP. NAT and existing relay migrations use the
manual installer. If enrollment fails, credentials are retained in
/opt/aexva-relay-v2; use the manual cascade form after correcting connectivity.
