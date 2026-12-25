import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
const source = readFileSync(new URL('../src/modules/naive/naive-config.ts', import.meta.url), 'utf8');
const { buildNaiveLabConfig, parseNaiveUserStats } = await import(
    'data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64')
);

const settings = {
    listenPort: 18446, statsPort: 18447, targetPort: 18448,
    certificatePath: '/tmp/naive-cert.pem', keyPath: '/tmp/naive-key.pem',
};

test('requires TLS and accounts, and binds only loopback', () => {
    const conf = buildNaiveLabConfig(settings, [{ username: '42', password: 'test-only' }]);
    assert.equal(conf.inbounds[0].listen, '127.0.0.1');
    assert.equal(conf.inbounds[0].tls.enabled, true);
    assert.equal(conf.experimental.v2ray_api.listen, '127.0.0.1:18447');
    assert.deepEqual(conf.experimental.v2ray_api.stats.users, ['42']);
    assert.deepEqual(conf.route.rules.at(-1), { action: 'reject' });
    assert.equal(buildNaiveLabConfig(settings, []), null);
});

test('rejects invalid ports, missing TLS paths, and conflicting or invalid credentials', () => {
    assert.throws(() => buildNaiveLabConfig({ ...settings, statsPort: 18446 }, []));
    assert.throws(() => buildNaiveLabConfig({ ...settings, keyPath: 'relative.pem' }, []));
    assert.throws(() => buildNaiveLabConfig(settings, [{ username: 'admin', password: 'p' }]));
    assert.throws(() => buildNaiveLabConfig(settings, [{ username: '42', password: '' }]));
    assert.throws(() => buildNaiveLabConfig(settings, [
        { username: '42', password: 'one' }, { username: '42', password: 'two' },
    ]));
    assert.equal(buildNaiveLabConfig(settings, [
        { username: '42', password: 'one' }, { username: '42', password: 'one' },
    ]).inbounds[0].users.length, 1);
});

test('maps per-user statistics without counting engine totals or losing precision', () => {
    assert.deepEqual(parseNaiveUserStats([
        { name: 'user>>>42>>>traffic>>>uplink', value: 100n },
        { name: 'user>>>42>>>traffic>>>downlink', value: 200n },
        { name: 'user>>>44>>>traffic>>>downlink', value: 3n },
        { name: 'inbound>>>naive-lab>>>traffic>>>uplink', value: 100n },
    ]), [
        { username: '42', uplink: 100, downlink: 200 },
        { username: '44', uplink: 0, downlink: 3 },
    ]);
    const name = 'user>>>42>>>traffic>>>uplink';
    assert.throws(() => parseNaiveUserStats([{ name, value: -1n }]));
    assert.throws(() => parseNaiveUserStats([{ name, value: 2n ** 53n }]));
    assert.throws(() => parseNaiveUserStats([{ name, value: 1n }, { name, value: 2n }]));
});
