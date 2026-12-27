// Keep this validation identical in panel and node. Legacy port/transport remains the primary binding.
export type MieruPortBinding = { protocol: 'TCP' | 'UDP'; port?: number; portRange?: string };
export type MieruMultiplexing =
    | 'MULTIPLEXING_DEFAULT'
    | 'MULTIPLEXING_OFF'
    | 'MULTIPLEXING_LOW'
    | 'MULTIPLEXING_MIDDLE'
    | 'MULTIPLEXING_HIGH';
export type MieruHandshake = 'HANDSHAKE_DEFAULT' | 'HANDSHAKE_STANDARD' | 'HANDSHAKE_NO_WAIT';
export function parseMieruOptions(port: number, input: unknown) {
    const settings = input as {
        transport?: unknown;
        extraPortBindings?: unknown;
        mtu?: unknown;
        tcpIdleSeconds?: unknown;
        multiplexing?: unknown;
        handshakeMode?: unknown;
    };
    if (
        !settings ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535 ||
        (settings.transport !== 'TCP' && settings.transport !== 'UDP')
    ) {
        throw new Error('Invalid Mieru primary binding');
    }
    const primary: MieruPortBinding = { port, protocol: settings.transport };
    const bindings = [primary];
    const seen = new Set([settings.transport + ':' + port]);
    const extras = settings.extraPortBindings ?? [];
    if (!Array.isArray(extras) || extras.length > 32)
        throw new Error('Invalid Mieru extra port bindings');
    for (const raw of extras) {
        if (
            !raw ||
            typeof raw !== 'object' ||
            !['TCP', 'UDP'].includes(raw.protocol) ||
            (raw.port === undefined) === (raw.portRange === undefined)
        )
            throw new Error('Invalid Mieru binding');
        const range = raw.portRange;
        const match = typeof range === 'string' ? /^(\d{1,5})-(\d{1,5})$/.exec(range) : null;
        const first = range === undefined ? raw.port : Number(match?.[1]);
        const last = range === undefined ? raw.port : Number(match?.[2]);
        if (
            !Number.isInteger(first) ||
            !Number.isInteger(last) ||
            first < 1 ||
            last > 65535 ||
            first > last ||
            last - first >= 64
        )
            throw new Error('Invalid Mieru port range');
        for (let p = first; p <= last; p++) {
            const key = raw.protocol + ':' + p;
            if (seen.has(key) || seen.size >= 64)
                throw new Error('Overlapping or excessive Mieru bindings');
            seen.add(key);
        }
        bindings.push(
            range === undefined
                ? { protocol: raw.protocol, port: first }
                : { protocol: raw.protocol, portRange: first + '-' + last },
        );
    }
    const mtu = settings.mtu;
    if (
        mtu !== undefined &&
        (typeof mtu !== 'number' || !Number.isInteger(mtu) || mtu < 1280 || mtu > 1500)
    )
        throw new Error('Mieru MTU must be between 1280 and 1500');
    const { tcpIdleSeconds, multiplexing, handshakeMode } = settings;
    if (
        tcpIdleSeconds !== undefined &&
        (typeof tcpIdleSeconds !== 'number' ||
            !Number.isInteger(tcpIdleSeconds) ||
            tcpIdleSeconds < 60 ||
            tcpIdleSeconds > 86400)
    )
        throw new Error('Mieru TCP idle timeout must be 60–86400 seconds');
    if (
        multiplexing !== undefined &&
        (typeof multiplexing !== 'string' ||
            ![
                'MULTIPLEXING_DEFAULT',
                'MULTIPLEXING_OFF',
                'MULTIPLEXING_LOW',
                'MULTIPLEXING_MIDDLE',
                'MULTIPLEXING_HIGH',
            ].includes(multiplexing))
    )
        throw new Error('Invalid Mieru multiplexing level');
    if (
        handshakeMode !== undefined &&
        (typeof handshakeMode !== 'string' ||
            !['HANDSHAKE_DEFAULT', 'HANDSHAKE_STANDARD', 'HANDSHAKE_NO_WAIT'].includes(
                handshakeMode,
            ))
    )
        throw new Error('Invalid Mieru handshake mode');
    return {
        bindings,
        mtu: mtu as number | undefined,
        ...(tcpIdleSeconds !== undefined ? { tcpIdleSeconds: tcpIdleSeconds as number } : {}),
        ...(multiplexing !== undefined ? { multiplexing: multiplexing as MieruMultiplexing } : {}),
        ...(handshakeMode !== undefined ? { handshakeMode: handshakeMode as MieruHandshake } : {}),
    };
}
export function parseNaiveTls(input: unknown) {
    const settings = input as { tlsMinVersion?: unknown; tlsMaxVersion?: unknown };
    const min = settings?.tlsMinVersion;
    const max = settings?.tlsMaxVersion;
    if (
        (min !== undefined && min !== '1.2' && min !== '1.3') ||
        (max !== undefined && max !== '1.2' && max !== '1.3') ||
        (min === '1.3' && max === '1.2')
    )
        throw new Error('Invalid Naive TLS version range');
    return { min: min as '1.2' | '1.3' | undefined, max: max as '1.2' | '1.3' | undefined };
}

export function parseNaiveOptions(input: unknown) {
    const { min, max } = parseNaiveTls(input);
    const s = (input ?? {}) as Record<string, unknown>;
    const transport = s.naiveTransport ?? 'h2';
    if (transport !== 'h2' && transport !== 'h3') throw new Error('Invalid Naive transport');
    if (transport === 'h3' && (min === '1.2' || max === '1.2'))
        throw new Error('Naive HTTP/3 requires TLS 1.3');
    const numeric = (key: string, lower: number, upper: number): number | undefined => {
        const value = s[key];
        if (value === undefined) return undefined;
        if (typeof value !== 'number' || !Number.isInteger(value) || value < lower || value > upper)
            throw new Error('Invalid Naive option: ' + key);
        return value;
    };
    const flag = (key: string): boolean | undefined => {
        const value = s[key];
        if (value === undefined) return undefined;
        if (typeof value !== 'boolean') throw new Error('Invalid Naive flag: ' + key);
        return value;
    };
    const choice = <T extends string>(key: string, choices: readonly T[]): T | undefined => {
        const value = s[key];
        if (value === undefined) return undefined;
        if (typeof value !== 'string' || !choices.includes(value as T))
            throw new Error('Invalid Naive choice: ' + key);
        return value as T;
    };
    const serverCongestion = choice('naiveCongestion', [
        'bbr',
        'bbr_standard',
        'bbr2',
        'bbr2_variant',
        'cubic',
        'reno',
    ] as const);
    const clientCongestion = choice('naiveClientCongestion', [
        'bbr',
        'bbr2',
        'cubic',
        'reno',
    ] as const);
    const keepAlive = numeric('naiveTcpKeepAlive', 1, 3600);
    const keepInterval = numeric('naiveTcpKeepAliveInterval', 1, 3600);
    const disableKeepAlive = flag('naiveDisableKeepAlive');
    const fastOpen = flag('naiveTcpFastOpen');
    const multiPath = flag('naiveTcpMultiPath');
    const concurrency = numeric('naiveClientConcurrency', 1, 8);
    const receiveWindow = numeric('naiveClientWindowMiB', 1, 128);
    const quicWindow = numeric('naiveClientQuicWindowMiB', 1, 128);
    const udpOverTCP = flag('naiveClientUdpOverTcp');
    return {
        min,
        max,
        transport,
        server: {
            ...(transport === 'h3'
                ? {
                      network: 'udp' as const,
                      ...(serverCongestion ? { quic_congestion_control: serverCongestion } : {}),
                  }
                : {
                      network: 'tcp' as const,
                      ...(keepAlive !== undefined ? { tcp_keep_alive: keepAlive + 's' } : {}),
                      ...(keepInterval !== undefined
                          ? { tcp_keep_alive_interval: keepInterval + 's' }
                          : {}),
                      ...(disableKeepAlive !== undefined
                          ? { disable_tcp_keep_alive: disableKeepAlive }
                          : {}),
                      ...(fastOpen !== undefined ? { tcp_fast_open: fastOpen } : {}),
                      ...(multiPath !== undefined ? { tcp_multi_path: multiPath } : {}),
                  }),
        },
        client: {
            ...(transport === 'h3'
                ? {
                      quic: true as const,
                      ...(clientCongestion ? { quic_congestion_control: clientCongestion } : {}),
                      ...(quicWindow !== undefined
                          ? { quic_session_receive_window: quicWindow + 'MB' }
                          : {}),
                  }
                : {}),
            ...(concurrency !== undefined ? { insecure_concurrency: concurrency } : {}),
            ...(receiveWindow !== undefined ? { stream_receive_window: receiveWindow + 'MB' } : {}),
            ...(udpOverTCP !== undefined ? { udp_over_tcp: udpOverTCP } : {}),
        },
    };
}
export type NaiveClientOptions = ReturnType<typeof parseNaiveOptions>['client'];
export type NaiveServerOptions = ReturnType<typeof parseNaiveOptions>['server'];
