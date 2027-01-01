import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
const source = readFileSync(
    new URL('../src/modules/mita/native-protocol-options.ts', import.meta.url),
    'utf8',
);
const { parseMieruOptions, parseNaiveTls, parseNaiveOptions } = await import(
    'data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64')
);
test('legacy Mieru primary only', () =>
    assert.deepEqual(parseMieruOptions(18443, { transport: 'TCP' }), {
        bindings: [{ port: 18443, protocol: 'TCP' }],
        mtu: undefined,
    }));
test('allows TCP and UDP ranges with MTU', () => {
    const result = parseMieruOptions(18443, {
        transport: 'TCP',
        extraPortBindings: [{ protocol: 'UDP', portRange: '18443-18445' }],
        mtu: 1400,
    });
    assert.equal(result.bindings[1].portRange, '18443-18445');
    assert.equal(result.mtu, 1400);
});
test('rejects overlaps, malformed ranges and excessive binds', () => {
    for (const range of ['18443-18445', '1-100', '5-3', 'bad', '65535-65536']) {
        assert.throws(() =>
            parseMieruOptions(18443, {
                transport: 'TCP',
                extraPortBindings: [{ protocol: 'TCP', portRange: range }],
            }),
        );
    }
    assert.throws(() => parseMieruOptions(18443, { transport: 'TCP', mtu: 1279 }));
});
test('TLS limits are optional and ordered', () => {
    assert.deepEqual(parseNaiveTls({}), { min: undefined, max: undefined });
    assert.deepEqual(parseNaiveTls({ tlsMinVersion: '1.2', tlsMaxVersion: '1.3' }), {
        min: '1.2',
        max: '1.3',
    });
    assert.throws(() => parseNaiveTls({ tlsMinVersion: '1.3', tlsMaxVersion: '1.2' }));
});

test('validates Mieru idle time and client profile options', () => {
    const options = parseMieruOptions(18443, {
        transport: 'TCP',
        tcpIdleSeconds: 120,
        multiplexing: 'MULTIPLEXING_HIGH',
        handshakeMode: 'HANDSHAKE_STANDARD',
    });
    assert.equal(options.tcpIdleSeconds, 120);
    assert.equal(options.multiplexing, 'MULTIPLEXING_HIGH');
    assert.throws(() => parseMieruOptions(18443, { transport: 'TCP', tcpIdleSeconds: 59 }));
    assert.throws(() => parseMieruOptions(18443, { transport: 'TCP', handshakeMode: 'oops' }));
    assert.throws(() => parseMieruOptions(18443, { transport: 'TCP', multiplexing: 'oops' }));
});

test('Naive TCP listener and client options are validated and keep legacy defaults', () => {
    assert.deepEqual(parseNaiveOptions({}).server, { network: 'tcp' });
    const output = parseNaiveOptions({
        naiveTcpKeepAlive: 30,
        naiveTcpFastOpen: true,
        naiveClientConcurrency: 2,
        naiveClientWindowMiB: 8,
        naiveClientUdpOverTcp: true,
    });
    assert.deepEqual(output.server, { network: 'tcp', tcp_keep_alive: '30s', tcp_fast_open: true });
    assert.deepEqual(output.client, {
        insecure_concurrency: 2,
        stream_receive_window: '8MB',
        udp_over_tcp: true,
    });
    assert.throws(() => parseNaiveOptions({ naiveClientConcurrency: 9 }));
    assert.throws(() => parseNaiveOptions({ naiveTcpFastOpen: 'true' }));
});
test('Naive QUIC requires TLS 1.3 and validated congestion settings', () => {
    const output = parseNaiveOptions({
        naiveTransport: 'h3',
        naiveCongestion: 'cubic',
        naiveClientCongestion: 'bbr',
        naiveClientQuicWindowMiB: 15,
    });
    assert.deepEqual(output.server, { network: 'udp', quic_congestion_control: 'cubic' });
    assert.deepEqual(output.client, {
        quic: true,
        quic_congestion_control: 'bbr',
        quic_session_receive_window: '15MB',
    });
    assert.throws(() => parseNaiveOptions({ naiveTransport: 'h3', tlsMaxVersion: '1.2' }));
    assert.throws(() => parseNaiveOptions({ naiveCongestion: 'invalid' }));
});

test('native health distinguishes idle, disabled, stale and operating engines', async () => {
    const source = readFileSync(
        new URL('../src/common/utils/native-protocol-health.ts', import.meta.url),
        'utf8',
    );
    const { protocolHealth } = await import(
        'data:text/javascript;base64,' +
            Buffer.from(stripTypeScriptTypes(source)).toString('base64')
    );
    assert.equal(protocolHealth(false, false, false, false, false), 'disabled');
    assert.equal(protocolHealth(true, false, true, true, false), 'sync-required');
    assert.equal(protocolHealth(true, true, false, false, false), 'disabled');
    assert.equal(protocolHealth(true, true, true, false, false), 'idle');
    assert.equal(protocolHealth(true, true, true, true, false), 'sync-required');
    assert.equal(protocolHealth(true, true, true, true, true), 'online');
});

test('Mieru cursor: repeat, reset, retired client and corrupt state', async () => {
    const source = readFileSync(
        new URL('../src/modules/mita/mieru-accounting.ts', import.meta.url),
        'utf8',
    );
    const { calculateMieruUsage, validateMieruStatsState } = await import(
        'data:text/javascript;base64,' +
            Buffer.from(stripTypeScriptTypes(source)).toString('base64')
    );
    const before = { 42: { uplink: 100, downlink: 200 } };
    assert.deepEqual(calculateMieruUsage(before, before).usage, []);
    assert.deepEqual(calculateMieruUsage(before, { 42: { uplink: 125, downlink: 203 } }).usage, [
        { username: '42', uplink: 25, downlink: 3 },
    ]);
    assert.deepEqual(calculateMieruUsage(before, { 42: { uplink: 4, downlink: 8 } }).usage, [
        { username: '42', uplink: 4, downlink: 8 },
    ]);
    assert.deepEqual(calculateMieruUsage(before, {}).baseline, before);
    assert.throws(() => validateMieruStatsState({ 42: { uplink: -1, downlink: 0 } }));
    assert.throws(() => validateMieruStatsState([]));
});
