/** Extract only panel-managed clients from the authoritative Xray snapshot. */
export function extractMieruUsers(config: Record<string, unknown>, managedTags: string[]) {
    const tags = new Set(managedTags);
    const users = new Map<string, string>();
    if (!Array.isArray(config.inbounds)) return [];
    for (const inbound of config.inbounds) {
        if (!inbound || !tags.has(inbound.tag)) continue;
        if (!Array.isArray(inbound.settings?.clients)) continue;
        for (const client of inbound.settings.clients) {
            if (!client || typeof client.email !== 'string' || !/^\d+$/.test(client.email))
                continue;
            if (typeof client.id !== 'string' || !client.id) {
                throw new Error('Managed client is missing its Mieru credential.');
            }
            const previous = users.get(client.email);
            if (previous && previous !== client.id) {
                throw new Error('Conflicting Mieru credentials in managed inbounds.');
            }
            users.set(client.email, client.id);
        }
    }
    return Array.from(users, ([username, password]) => ({ username, password }));
}
