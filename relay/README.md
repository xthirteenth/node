# AEXVA Mieru cascade (one exit per relay instance)

The existing node deployment is unchanged. Install this relay separately on the entry VPS, with Docker Compose and OpenSSL already installed:

    sudo bash relay/install.sh PUBLIC_IPV4 8443 9443

Data port 8443 accepts TCP or UDP according to the saved exit transport. Restrict management port 9443 to the panel's source IP using your provider firewall (do not expose it publicly to arbitrary clients). Open only the selected data transport to users. Use a public IPv4 for both endpoints. Copy the printed management username, generated password and public TLS certificate to the administrator's Cascade form, along with the entry public IPv4 and ports. No SSH login is required. Save exit Mieru settings first. The panel configures the relay over authenticated HTTPS; the exit authenticates individual Mieru clients and accounts for traffic. The same exit appears separately as direct and cascade in AEXVA subscriptions.

A relay instance is dedicated to one exit node UUID. It persists only its fixed destination and does not store subscriber credentials. Disable in the panel removes the cascade from future subscriptions, but does not stop the relay or invalidate already cached profiles; stop it on the entry VPS with `docker compose -f relay/compose.yml stop` if needed. If the direct exit IP, port or protocol is changed, reprovision the cascade before it is advertised again. Certificate renewal and entry health checks are manual in this version. Back up the state directory securely, never commit it.

Run isolated tests: `node --test relay/relay.test.mjs` (Node 24 and OpenSSL).
