# AEXVA NaiveProxy integration

Status: **DEV candidate verified end-to-end (HTTP/2 TCP). Not production-ready.**
The Mieru/Xray release branch remains unchanged.

## Phase 1: engine verification

- Pin sing-box v1.13.13 (commit 78b2e12fbdd85e6ec956647d6f79cf0bba85c6ba)
  and compile with `with_v2ray_api` in CI; HTTP/2 TCP first.
- Bind the lab proxy and its unauthenticated statistics API to loopback only.
- Require TLS with an ephemeral certificate and at least one authenticated account.
- Route to the local echo fixture only; reject other destinations.
- Test invalid credentials, positive bidirectional traffic, per-user byte counters,
  and credential revocation on restart. The CI job cannot publish or deploy images.
- The parser validates integer range and prevents duplicate counters.

Run the pure checks with Node 24:
```sh
node --test test/naive-config.test.mjs
```
For the real engine smoke test use a freshly built pinned binary:
```sh
SING_BOX_BINARY=/absolute/path/to/sing-box node --test test/naive-engine.test.mjs
```
The latter deliberately skips without the binary. Never run this fixture against
live credentials, live nodes or an existing proxy listener.

## Phase 2: cumulative checkpoint (experimental)

The pinned Linux engine is patched in CI using `engine/naive/apply-persistence.py`.
With `AEXVA_STATS_STATE_FILE=/private/persistent/path/stats.json` set on the
**run** process, counters are restored across process replacement. The parent
directory must have private permissions and later must be mounted as a
persistent node volume. No separate MySQL server is needed. The central
PostgreSQL database remains the subscription/billing authority.

- Atomic replace + file and directory fsync; a single-writer file lock;
  fail startup on malformed state or unavailable storage.
- Checkpoint once per second while counters change and on orderly engine close.
  Missing file means an intentionally fresh state; persistent volume must not
  be deleted by deployment.
- Every statistics RPC returns an atomically persisted snapshot, not live counters
  newer than the checkpoint. This prevents a returned total from rolling back
  after a process crash. Failed writes fail the RPC rather than returning an
  uncommitted total.
- Keep counters cumulative. Reset RPCs are rejected; consumer must persist
  acknowledged baselines and deal with monotonically growing totals.
- An abrupt power loss/SIGKILL can still lose traffic since the last durable
  checkpoint (normally around one second, **not** a hard bound under I/O
  stalls); late in-flight increments during shutdown also need stress testing.
  A database alone cannot make network writes and accounting atomic.
- CI tests normal auth/traffic, disabled reset, retained counters after
  revocation/restart, and immediate restoration after SIGKILL following the statistics RPC.
  This is not yet strict crash-proof quota billing.

## Phase 3: cumulative billing contract (wired on DEV)

`calculateNaiveUsage` validates decimal-string int64 totals, rejects lost or
regressed counters, and computes exact per-user increments. Replaying a sample
against its committed baseline is a no-op. Retired users remain in the counter
snapshot. The panel acquires a per-node transaction lock and commits the next baseline
and usage increments together in PostgreSQL (backend 0369431). Do **not** feed
Naive cumulative counters into the existing reset-style user stats endpoint:
that workflow acknowledges before the downstream accounting transaction.

## Node candidate

The Node branch now recognizes a single `naive` inbound, treats it as an
independent authorization tag, filters it from Xray's configuration, and
reconciles all granted/revoked accounts in one sing-box process replacement.
Set `NAIVE_ENABLED=true`, provide a trusted certificate and key at
`NAIVE_CERT_PATH`/`NAIVE_KEY_PATH`, and mount a persistent private `/var/lib/naive`.
The internal stats API is loopback-only; the authenticated node endpoint
`GET /node/stats/naive-cumulative-stats` reads durable cumulative snapshots.
The pinned DEV node image is `ghcr.io/xthirteenth/node:sha-52791bda465e53b6daa5ef57a6fabfc5ed8be0d1`.
On DEV the Naive host uses a separately assigned squad, port 18446 and a trusted
certificate hostname. The unauthenticated statistics listener is never exposed.
Real HTTP traffic and invalid credentials were verified, as was rejection of
a loopback destination. The public hostname was tested from DEV itself; an
external client/network test is still needed.

### DEV acceptance

- Four independent paths: Mieru, VLESS Reality, VLESS XHTTP and Naive HTTP/2.
- All paths granted, Naive only, Mieru/VLESS only, all revoked, all restored.
- Native links match the authorized real hosts; Naive is `naive+https://`.
- PostgreSQL migration, replay-safe cumulative accounting and regression rollback
  tested against an isolated copy of DEV PostgreSQL. The persistent counters
  increased after a node container replacement.
- No separate MySQL service. No changes to production services.

## Remaining production-readiness gates

1. **User lifecycle and accounting:** sing-box V2Ray API counters are in memory
   and disappear when the box reloads. See upstream issue
   [#4059](https://github.com/SagerNet/sing-box/issues/4059). Its inbound config
   users are static. A production design must prevent traffic accounting loss
   during additions, revocations and restarts, including traffic in flight;
   merely polling immediately before restart does not guarantee this. Either
   implement a stable dynamic authorization/accounting adapter or explicitly
   validate a quiesce/drain protocol with durable counters and crash behavior.
   Wire full reconciliation, incremental user updates and fail-closed health.
2. **Node and TLS:** separate listener, externally provisioned trusted certificate
   with renewal, no public stats API, private/link-local/metadata egress policy,
   DNS rebinding protections, health and bounded failure recovery; package the
   pinned engine in the node image only after passing the engine checks.
3. **Panel and subscriptions:** per-node advertised endpoint, protocol enable flag,
   per-user eligibility, revocation and quota handling, optional native link format
   verified against target clients, AEXVA profile schema and cascade validation.
4. **Mobile:** existing Mieru client engine and profile validator are not proof
   of Naive support. Validate Android and iOS engine builds separately, including
   TLS, real traffic, DNS, IPv6 and reconnection. HTTP/3 is a separate phase.

Do not promote this DEV candidate to production while these gates are outstanding. User-list changes currently replace the sing-box child, interrupting other active Naive sessions; a production hot-reload design is still needed. Billing is not fully crash-proof, and Naive-specific online metrics/first-connect event parity and client compatibility must be validated.
