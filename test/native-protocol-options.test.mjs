import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
const source = readFileSync(
    new URL('../src/modules/mita/native-protocol-options.ts', import.meta.url),
    'utf8',
);
const { parseMieruOptions, parseNaiveTls } = await import(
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
