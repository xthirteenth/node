/** Wire-safe cumulative bytes. The consumer must store these totals and apply
 * the resulting usage in the same PostgreSQL transaction, under a node lock.
 * This module does not acknowledge/reset counters or mutate billing state. */
export interface NaiveCumulativeUser {
    username: string;
    uplink: string;
    downlink: string;
}

const MAX_COUNTER = (1n << 63n) - 1n;

function decodeSnapshot(users: readonly NaiveCumulativeUser[]) {
    const result = new Map<string, { uplink: bigint; downlink: bigint }>();
    const decode = (value: string): bigint => {
        if (typeof value !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(value)) {
            throw new Error('Invalid Naive cumulative byte counter');
        }
        const bytes = BigInt(value);
        if (bytes > MAX_COUNTER) throw new Error('Naive cumulative byte counter overflow');
        return bytes;
    };
    for (const user of users) {
        if (!/^[1-9]\d*$/.test(user.username) || result.has(user.username)) {
            throw new Error('Invalid or duplicate Naive accounting user');
        }
        result.set(user.username, { uplink: decode(user.uplink), downlink: decode(user.downlink) });
    }
    return result;
}

/** An engine that loses its persistent volume must not resume billing from zero.
 * Missing previous users and regressed totals are errors, even after revocation:
 * the durable engine retains historical counters. Duplicate polls are harmless. */
export function calculateNaiveUsage(
    previous: readonly NaiveCumulativeUser[],
    current: readonly NaiveCumulativeUser[],
): { baseline: NaiveCumulativeUser[]; usage: NaiveCumulativeUser[] } {
    const before = decodeSnapshot(previous);
    const now = decodeSnapshot(current);
    const baseline: NaiveCumulativeUser[] = [];
    const usage: NaiveCumulativeUser[] = [];
    for (const username of before.keys()) {
        if (!now.has(username)) throw new Error('Naive cumulative accounting user disappeared');
    }
    for (const [username, totals] of now) {
        const old = before.get(username) ?? { uplink: 0n, downlink: 0n };
        if (totals.uplink < old.uplink || totals.downlink < old.downlink) {
            throw new Error('Naive cumulative counters regressed');
        }
        const uplink = totals.uplink - old.uplink;
        const downlink = totals.downlink - old.downlink;
        baseline.push({
            username,
            uplink: totals.uplink.toString(),
            downlink: totals.downlink.toString(),
        });
        if (uplink || downlink) {
            usage.push({ username, uplink: uplink.toString(), downlink: downlink.toString() });
        }
    }
    return { baseline, usage };
}
