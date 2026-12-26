import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const source = readFileSync(
    new URL('../src/modules/naive/naive-accounting.ts', import.meta.url),
    'utf8',
);
const { calculateNaiveUsage } = await import(
    'data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64')
);
const user = (username, uplink, downlink) => ({ username, uplink, downlink });

test('cumulative samples are exact and idempotent after the baseline is committed', () => {
    const snapshot = [user('42', '9007199254740993', '3')];
    const first = calculateNaiveUsage([], snapshot);
    assert.deepEqual(first.usage, snapshot);
    assert.deepEqual(calculateNaiveUsage(first.baseline, snapshot).usage, []);
    const next = [user('42', '9007199254740995', '7'), user('43', '10', '20')];
    assert.deepEqual(calculateNaiveUsage(first.baseline, next).usage, [
        user('42', '2', '4'),
        user('43', '10', '20'),
    ]);
    assert.deepEqual(
        calculateNaiveUsage(first.baseline, next),
        calculateNaiveUsage(first.baseline, next),
    );
});

test('refuses lost state, stale snapshots, invalid and duplicate totals', () => {
    const baseline = [user('42', '10', '20')];
    assert.throws(() => calculateNaiveUsage(baseline, []), /disappeared/);
    assert.throws(() => calculateNaiveUsage(baseline, [user('42', '11', '19')]), /regressed/);
    for (const invalid of ['-1', '01', '1e6', '9223372036854775808']) {
        assert.throws(() => calculateNaiveUsage([], [user('42', invalid, '0')]));
    }
    assert.throws(() => calculateNaiveUsage([], [user('42', '1', '1'), user('42', '2', '2')]));
    assert.throws(() => calculateNaiveUsage([], [user('invalid', '1', '1')]));
});
