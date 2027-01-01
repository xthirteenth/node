export type MieruStatsState = Record<string, { uplink: number; downlink: number }>;

export function validateMieruStatsState(raw: unknown): MieruStatsState {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Invalid Mieru traffic baseline');
    }
    const result: MieruStatsState = {};
    for (const [name, value] of Object.entries(raw)) {
        if (
            !/^[0-9]+$/.test(name) ||
            !value ||
            typeof value !== 'object' ||
            !Number.isSafeInteger(value.uplink) ||
            value.uplink < 0 ||
            !Number.isSafeInteger(value.downlink) ||
            value.downlink < 0
        ) {
            throw new Error('Invalid Mieru traffic counter');
        }
        result[name] = { uplink: value.uplink, downlink: value.downlink };
    }
    return result;
}

/** Missing users keep their old cursor. An observed regression is a daemon reset. */
export function calculateMieruUsage(previous: MieruStatsState, current: MieruStatsState) {
    const usage: { username: string; uplink: number; downlink: number }[] = [];
    for (const [username, now] of Object.entries(current)) {
        const before = previous[username] ?? { uplink: 0, downlink: 0 };
        const uplink = now.uplink >= before.uplink ? now.uplink - before.uplink : now.uplink;
        const downlink =
            now.downlink >= before.downlink ? now.downlink - before.downlink : now.downlink;
        if (uplink || downlink) usage.push({ username, uplink, downlink });
    }
    return { usage, baseline: { ...previous, ...current } };
}
