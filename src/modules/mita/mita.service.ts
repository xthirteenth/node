import type { MieruPortBinding } from './native-protocol-options';

import { getSemaphore } from '@henrygd/semaphore';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { Injectable, Logger, OnModuleInit } from '@nestjs/common';

import { TypedConfigService } from '@common/config/app-config/typed-config.service';
import { protocolHealth, type NativeProtocolHealth } from '@common/utils/native-protocol-health';

import {
    calculateMieruUsage,
    validateMieruStatsState,
    type MieruStatsState,
} from './mieru-accounting';

export interface IMitaUserInput {
    username: string;
    password: string;
}

export interface IMitaUserStat {
    username: string;
    uplink: number;
    downlink: number;
}

type IMitaMetricGroup = {
    UploadBytes?: number;
    DownloadBytes?: number;
};

type IMitaMetrics = {
    users?: Record<string, IMitaMetricGroup>;
};

@Injectable()
export class MitaService implements OnModuleInit {
    private readonly logger = new Logger(MitaService.name);
    private readonly statsMutex = getSemaphore();
    private readonly configMutex = getSemaphore();
    private synchronized = false;
    private activeTag: string | null = null;

    public isMieruTag(tag: string): boolean {
        return this.activeTag === tag;
    }
    private readonly statsStatePath = '/var/lib/mita/aexva-stats-baseline.json';
    private readonly nodeStatsStatePath = '/var/lib/mita/aexva-node-stats-baseline.json';
    private readonly configFilePath =
        process.env.MITA_CONFIG_JSON_FILE ?? '/var/lib/mita/server.json';
    private readonly mitaBinary = '/usr/local/bin/mita';

    constructor(private readonly config: TypedConfigService) {}

    public async onModuleInit(): Promise<void> {
        if (!this.isEnabled()) {
            this.logger.log('Mieru integration is disabled.');
            return;
        }

        // s6 starts the RPC daemon concurrently with Nest. Do not restore stale users
        // from disk before the panel sends its authoritative snapshot.
        let status: string | undefined;
        for (let attempt = 0; attempt < 20; attempt++) {
            try {
                status = await this.runMita(['status']);
                break;
            } catch (error) {
                if (attempt === 19) throw error;
                await delay(500);
            }
        }
        if (status?.includes('RUNNING')) {
            await this.runMita(['stop']);
        }
        this.logger.log('Mieru is waiting for an authoritative panel user snapshot.');
    }

    public async syncUsers(
        users: IMitaUserInput[],
        binding: {
            tag: string;
            port: number;
            protocol: 'TCP' | 'UDP';
            bindings?: MieruPortBinding[];
            mtu?: number;
            tcpIdleSeconds?: number;
        } | null,
    ): Promise<void> {
        if (!this.isEnabled()) return;

        await this.configMutex.acquire();
        try {
            this.activeTag = binding?.tag ?? null;
            const nextUsers = this.hashUsers(binding ? users : []);
            const previous = await this.readConfig();
            const portBindings = binding?.bindings ?? [
                {
                    port: binding?.port ?? this.config.get('MIERU_PORT'),
                    protocol: binding?.protocol ?? this.config.get('MIERU_PROTOCOL'),
                },
            ];
            const oldAdvanced = (previous.advancedSettings ?? {}) as Record<string, unknown>;
            const idleTimeout = binding?.tcpIdleSeconds ? String(binding.tcpIdleSeconds) + 's' : '';
            const advancedSettings = { ...oldAdvanced, tcpIdleTimeout: idleTimeout };
            const oldUsers = Array.isArray(previous.users) ? previous.users : [];
            const unchanged =
                this.synchronized &&
                JSON.stringify(oldUsers) === JSON.stringify(nextUsers) &&
                JSON.stringify(previous.portBindings) === JSON.stringify(portBindings) &&
                (previous.mtu ?? 0) === (binding?.mtu ?? 0) &&
                (oldAdvanced.tcpIdleTimeout ?? '') === idleTimeout;
            if (!unchanged) {
                await this.applyConfigPatch(
                    {
                        ...previous,
                        portBindings,
                        mtu: binding?.mtu ?? 0,
                        advancedSettings,
                        users: nextUsers,
                    },
                    true,
                );
            }
            const status = await this.runMita(['status']);
            if (nextUsers.length === 0) {
                if (status.includes('RUNNING')) await this.runMita(['stop']);
            } else if (!unchanged || !status.includes('RUNNING')) {
                await this.ensureProxyRunning(status);
            }
            this.synchronized = true;
        } catch (error) {
            this.synchronized = false;
            // Never keep serving a stale authorization snapshot after a failed sync.
            await this.stopProxy().catch(() => undefined);
            throw error;
        } finally {
            this.configMutex.release();
        }
    }

    /** A dead daemon/listener must be reconciled from the panel, not the disk snapshot. */
    public async getProtocolHealth(): Promise<NativeProtocolHealth> {
        if (!this.isEnabled()) return 'disabled';
        await this.configMutex.acquire();
        try {
            if (!this.synchronized) return 'sync-required';
            if (!this.activeTag) return 'disabled';
            const hasUsers = await this.hasUsers();
            const status = await this.runMita(['status'], 3000);
            const health = protocolHealth(true, true, true, hasUsers, status.includes('RUNNING'));
            if (health === 'sync-required') this.synchronized = false;
            return health;
        } catch {
            this.synchronized = false;
            await this.stopProxy().catch(() => undefined);
            return 'sync-required';
        } finally {
            this.configMutex.release();
        }
    }

    public isReady(): boolean {
        return !this.isEnabled() || this.synchronized;
    }

    public async stop(): Promise<void> {
        if (!this.isEnabled()) return;
        await this.configMutex.acquire();
        try {
            this.synchronized = false;
            await this.stopProxy();
        } finally {
            this.configMutex.release();
        }
    }

    private async stopProxy(): Promise<void> {
        const status = await this.runMita(['status']);
        if (status.includes('RUNNING')) await this.runMita(['stop']);
    }

    public async addUser(username: string, password: string): Promise<void> {
        await this.addUsers([{ username, password }]);
    }

    public async addUsers(users: IMitaUserInput[]): Promise<void> {
        if (!this.isEnabled() || users.length === 0) {
            return;
        }

        await this.configMutex.acquire();
        try {
            if (!this.synchronized) throw new Error('Mieru is waiting for a full user sync.');
            await this.applyConfigPatch({ users: this.hashUsers(users) });
            await this.ensureProxyRunning();
        } catch (error) {
            this.synchronized = false;
            await this.stopProxy().catch(() => undefined);
            throw error;
        } finally {
            this.configMutex.release();
        }
    }

    private hashUsers(users: IMitaUserInput[]): { name: string; hashedPassword: string }[] {
        const byUsername = new Map<string, { name: string; hashedPassword: string }>();
        for (const user of users) {
            if (!user.username || Buffer.byteLength(user.username, 'utf8') > 64) {
                throw new Error('Mieru username must contain between 1 and 64 UTF-8 bytes.');
            }
            if (!user.password) {
                throw new Error(`Mieru password is missing for user ${user.username}.`);
            }

            const hashedPassword = createHash('sha256')
                .update(user.password, 'utf8')
                .update(Buffer.from([0]))
                .update(user.username, 'utf8')
                .digest('hex');

            byUsername.set(user.username, {
                name: user.username,
                hashedPassword,
            });
        }

        return Array.from(byUsername.values()).sort((a, b) => a.name.localeCompare(b.name));
    }

    public async removeUsers(usernames: string[]): Promise<void> {
        if (!this.isEnabled()) {
            return;
        }

        const uniqueUsernames = Array.from(new Set(usernames.filter(Boolean)));
        if (uniqueUsernames.length === 0) {
            return;
        }

        await this.configMutex.acquire();
        try {
            if (!this.synchronized) throw new Error('Mieru is waiting for a full user sync.');
            const previous = await this.readConfig();
            const old = Array.isArray(previous.users) ? previous.users : [];
            const remaining = old.filter((u) => !uniqueUsernames.includes(u.name));
            if (remaining.length === old.length) return;
            await this.applyConfigPatch({ ...previous, users: remaining }, true);
            // Discard authenticated multiplexed sessions as well as future logins.
            await this.stopProxy();
            if (await this.hasUsers()) {
                await this.ensureProxyRunning();
            } else {
                await this.stopProxy();
            }
        } catch (error) {
            this.synchronized = false;
            await this.stopProxy().catch(() => undefined);
            throw error;
        } finally {
            this.configMutex.release();
        }
    }

    public async getUserStats(
        reset: boolean,
        scope: 'user' | 'node' = 'user',
    ): Promise<IMitaUserStat[]> {
        if (!this.isEnabled()) {
            return [];
        }

        await this.statsMutex.acquire();
        try {
            const metricsJson = await this.runMita(['get', 'metrics']);
            const metrics = JSON.parse(metricsJson) as IMitaMetrics;
            const current: MieruStatsState = {};

            for (const [username, group] of Object.entries(metrics.users ?? {})) {
                const uplink = Number(group.UploadBytes ?? 0);
                const downlink = Number(group.DownloadBytes ?? 0);
                if (
                    !Number.isSafeInteger(uplink) ||
                    !Number.isSafeInteger(downlink) ||
                    uplink < 0 ||
                    downlink < 0
                ) {
                    throw new Error('Invalid Mieru traffic metric');
                }
                current[username] = {
                    uplink,
                    downlink,
                };
            }

            const path = scope === 'node' ? this.nodeStatsStatePath : this.statsStatePath;
            // Avoid a retroactive node-usage charge when enabling the aggregate for
            // an existing installation. Seed its independent cursor from the user cursor.
            const previous = await this.readStatsState(
                path,
                scope === 'node' ? this.statsStatePath : undefined,
            );
            const { usage, baseline } = calculateMieruUsage(
                previous,
                validateMieruStatsState(current),
            );
            if (reset) {
                await this.writeStatsState(baseline, path);
            }

            return usage;
        } finally {
            this.statsMutex.release();
        }
    }

    public async getNodeStats(
        reset: boolean,
    ): Promise<{ tag: string; uplink: number; downlink: number } | null> {
        const tag = this.activeTag;
        if (!tag) return null;
        const users = await this.getUserStats(reset, 'node');
        return users.reduce(
            (total, user) => ({
                tag,
                uplink: total.uplink + user.uplink,
                downlink: total.downlink + user.downlink,
            }),
            { tag, uplink: 0, downlink: 0 },
        );
    }

    private isEnabled(): boolean {
        return this.config.get('MIERU_ENABLED');
    }

    private async ensureProxyRunning(currentStatus?: string): Promise<void> {
        const status = currentStatus ?? (await this.runMita(['status']));
        if (status.includes('RUNNING')) {
            try {
                await this.runMita(['reload']);
            } catch (error) {
                this.logger.warn(
                    `Mieru listener reload failed; restarting proxy: ${String(error)}`,
                );
                await this.runMita(['stop']);
                await this.runMita(['start']);
            }
            return;
        }

        await this.runMita(['start']);
    }

    private async readConfig(): Promise<Record<string, unknown>> {
        try {
            return JSON.parse(await readFile(this.configFilePath, 'utf8')) as Record<
                string,
                unknown
            >;
        } catch (error) {
            if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
                return {};
            }
            throw error;
        }
    }

    private async hasUsers(): Promise<boolean> {
        const config = await this.readConfig();
        return Array.isArray(config.users) && config.users.length > 0;
    }

    private async applyConfigPatch(patch: Record<string, unknown>, replace = false): Promise<void> {
        const tempDirectory = await mkdtemp(join(tmpdir(), 'aexva-mita-'));
        const configPath = join(tempDirectory, 'patch.json');

        try {
            await writeFile(configPath, JSON.stringify(patch), { encoding: 'utf8', mode: 0o600 });
            await this.runMita([replace ? 'replace' : 'apply', 'config', configPath]);
        } finally {
            await rm(tempDirectory, { recursive: true, force: true });
        }
    }

    private runMita(args: string[], timeout = 30_000): Promise<string> {
        return new Promise((resolve, reject) => {
            execFile(
                this.mitaBinary,
                args,
                { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 },
                (error, stdout, stderr) => {
                    if (error) {
                        const details = String(stderr || error.message).trim();
                        reject(new Error(`mita ${args.join(' ')} failed: ${details}`));
                        return;
                    }
                    resolve(String(stdout).trim());
                },
            );
        });
    }

    private async readStatsState(
        path = this.statsStatePath,
        fallback?: string,
    ): Promise<MieruStatsState> {
        try {
            const content = await readFile(path, 'utf8');
            return validateMieruStatsState(JSON.parse(content));
        } catch (error) {
            if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
                return fallback ? this.readStatsState(fallback) : {};
            }
            this.logger.error(`Unable to read Mieru traffic baseline: ${String(error)}`);
            throw error;
        }
    }

    private async writeStatsState(
        state: MieruStatsState,
        path = this.statsStatePath,
    ): Promise<void> {
        const tempPath = `${path}.tmp`;
        const handle = await open(tempPath, 'w', 0o600);
        try {
            await handle.writeFile(JSON.stringify(state), 'utf8');
            await handle.sync();
        } finally {
            await handle.close();
        }
        await rename(tempPath, path);
        const dir = await open(dirname(path), 'r');
        try {
            await dir.sync();
        } finally {
            await dir.close();
        }
    }
}
