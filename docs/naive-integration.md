# AEXVA NaiveProxy integration — isolated engine lab

Status: **experimental; no production wiring, no deployment, no subscription exposure.**
The working Mieru and Xray branch is untouched.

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

## Blocking work before enabling Naive on AEXVA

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

Do not advertise Naive or open it to the network while these gates are outstanding.
