export type NativeProtocolHealth = 'disabled' | 'idle' | 'online' | 'sync-required';

export function protocolHealth(
    enabled: boolean,
    synchronized: boolean,
    configured: boolean,
    hasUsers: boolean,
    running: boolean,
): NativeProtocolHealth {
    if (!enabled) return 'disabled';
    if (!synchronized) return 'sync-required';
    if (!configured) return 'disabled';
    if (!hasUsers) return 'idle';
    return running ? 'online' : 'sync-required';
}
