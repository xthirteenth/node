import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const source = readFileSync(new URL('../src/modules/mita/extract-mieru-users.ts', import.meta.url), 'utf8');
const { extractMieruUsers } = await import(
    'data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64')
);

test('deduplicates managed clients and ignores unmanaged tags', () => {
    const client = { email: '42', id: 'example-id' };
    const inbound = (tag, clients) => ({ tag, settings: { clients } });
    assert.deepEqual(extractMieruUsers({ inbounds: [
        inbound('vless', [client]), inbound('trojan', [client]),
        inbound('unmanaged', [{ email: '43', id: 'other' }]),
    ] }, ['vless', 'trojan']), [{ username: '42', password: 'example-id' }]);
});
test('empty snapshot revokes all users', () => {
    assert.deepEqual(extractMieruUsers({ inbounds: [] }, []), []);
});
test('conflicts fail closed', () => {
    assert.throws(() => extractMieruUsers({ inbounds: [
        { tag: 'a', settings: { clients: [{ email: '42', id: 'a' }, { email: '42', id: 'b' }] } },
    ] }, ['a']), /Conflicting/);
});
