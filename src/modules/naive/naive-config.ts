export interface NaiveUser {
    username: string;
    password: string;
}

export interface NaiveLabSettings {
    listenPort: number;
    statsPort: number;
    targetPort: number;
    certificatePath: string;
    keyPath: string;
    tlsMinVersion?: '1.2' | '1.3';
    tlsMaxVersion?: '1.2' | '1.3';
    serverOptions?: import('../mita/native-protocol-options').NaiveServerOptions;
}

/**
 * An isolated engine verification profile, deliberately NOT a deployable node profile.
 * The only reachable destination is the loopback smoke-test echo server.
 */
export function buildNaiveLabConfig(
    settings: NaiveLabSettings,
    users: NaiveUser[],
    dynamic = false,
) {
    const ports = [settings.listenPort, settings.statsPort, settings.targetPort];
    if (
        ports.some((port) => !Number.isInteger(port) || port < 1024 || port > 65535) ||
        new Set(ports).size !== ports.length
    ) {
        throw new Error('Naive lab requires three distinct unprivileged ports.');
    }
    if (!settings.certificatePath.startsWith('/') || !settings.keyPath.startsWith('/')) {
        throw new Error('Naive requires absolute TLS certificate and key paths.');
    }

    const unique = new Map<string, string>();
    for (const { username, password } of users) {
        if (!/^\d+$/.test(username) || !password || /[\r\n\0]/.test(password)) {
            throw new Error('Invalid Naive user credential.');
        }
        if (unique.has(username) && unique.get(username) !== password) {
            throw new Error('Conflicting Naive user credentials.');
        }
        unique.set(username, password);
    }

    // No implicit unauthenticated listener, even if a future engine accepts empty users.
    if (unique.size === 0 && !dynamic) return null;
    if (dynamic && unique.size) throw new Error('Dynamic Naive starts without static users');
    const accounts = Array.from(unique, ([username, password]) => ({ username, password })).sort(
        (a, b) => a.username.localeCompare(b.username),
    );

    return {
        log: { disabled: true },
        inbounds: [
            {
                type: 'naive',
                tag: 'naive-lab',
                listen: '127.0.0.1',
                listen_port: settings.listenPort,
                network: 'tcp',
                ...settings.serverOptions,
                users: accounts,
                tls: {
                    enabled: true,
                    certificate_path: settings.certificatePath,
                    key_path: settings.keyPath,
                    ...(settings.tlsMinVersion ? { min_version: settings.tlsMinVersion } : {}),
                    ...(settings.tlsMaxVersion ? { max_version: settings.tlsMaxVersion } : {}),
                },
            },
        ],
        outbounds: [{ type: 'direct', tag: 'direct' }],
        route: {
            rules: [
                {
                    ip_cidr: ['127.0.0.1/32'],
                    port: settings.targetPort,
                    action: 'route',
                    outbound: 'direct',
                },
                { action: 'reject' },
            ],
        },
        experimental: {
            v2ray_api: {
                listen: `127.0.0.1:${settings.statsPort}`,
                stats: { enabled: true, users: accounts.map((user) => user.username) },
            },
        },
    };
}

export interface NaiveStat {
    name: string;
    value: bigint;
}

/** Convert the engine counters to the node's user statistics shape without truncation. */
export function parseNaiveUserStats(stats: NaiveStat[]) {
    const users = new Map<string, { username: string; uplink: number; downlink: number }>();
    const seen = new Set<string>();
    for (const { name, value } of stats) {
        const match = /^user>>>(\d+)>>>traffic>>>(uplink|downlink)$/.exec(name);
        if (!match) continue;
        if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER) || seen.has(name)) {
            throw new Error('Invalid or duplicate Naive user counter.');
        }
        seen.add(name);
        const username = match[1];
        const user = users.get(username) ?? { username, uplink: 0, downlink: 0 };
        if (match[2] === 'uplink') user.uplink = Number(value);
        else user.downlink = Number(value);
        users.set(username, user);
    }
    return Array.from(users.values()).sort((a, b) => a.username.localeCompare(b.username));
}

/** Node config is separate from the loopback echo-only test fixture. It is
 * explicitly opt-in and requires a trusted externally provisioned TLS pair.
 * Resolve names before enforcing destination restrictions. HTTP/2 TCP only. */
export function buildNaiveNodeConfig(
    settings: Omit<NaiveLabSettings, 'targetPort'>,
    users: NaiveUser[],
    dynamic = false,
) {
    const fixture = buildNaiveLabConfig(
        {
            ...settings,
            targetPort: [18080, 18081, 18082].find(
                (p) => p !== settings.listenPort && p !== settings.statsPort,
            )!,
        },
        users,
        dynamic,
    );
    if (!fixture) return null;
    return {
        ...fixture,
        inbounds: fixture.inbounds.map((i) => ({ ...i, tag: 'naive', listen: '0.0.0.0' })),
        dns: { servers: [{ type: 'local', tag: 'local' }], final: 'local' },
        route: {
            rules: [
                { action: 'resolve', server: 'local' },
                { ip_is_private: true, action: 'reject' },
                {
                    ip_cidr: [
                        '0.0.0.0/8',
                        '100.64.0.0/10',
                        '127.0.0.0/8',
                        '169.254.0.0/16',
                        '224.0.0.0/4',
                        '240.0.0.0/4',
                        '::/128',
                        '::1/128',
                        '::ffff:0:0/96',
                        'fe80::/10',
                        'fc00::/7',
                        'ff00::/8',
                    ],
                    action: 'reject',
                },
            ],
            final: 'direct',
        },
    };
}
