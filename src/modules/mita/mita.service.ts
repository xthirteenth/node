import { getSemaphore } from '@henrygd/semaphore';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Injectable, Logger, OnModuleInit } from '@nestjs/common';

import { TypedConfigService } from '@common/config/app-config/typed-config.service';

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

type IMitaStatsState = Record<string, { uplink: number; downlink: number }>;

@Injectable()
export class MitaService implements OnModuleInit {
    private readonly logger = new Logger(MitaService.name);
    private readonly statsMutex = getSemaphore();
    private readonly statsStatePath = '/var/lib/mita/aexva-stats-baseline.json';
    private readonly configFilePath =
        process.env.MITA_CONFIG_JSON_FILE ?? '/var/lib/mita/server.json';
    private readonly mitaBinary = '/usr/local/bin/mita';

    constructor(private readonly config: TypedConfigService) {}

    public async onModuleInit(): Promise<void> {
        if (!this.isEnabled()) {
            this.logger.log('Mieru integration is disabled.');
            return;
        }

        const status = await this.runMita(['status']);
        const port = this.config.get('MIERU_PORT');
        const protocol = this.config.get('MIERU_PROTOCOL');

        await this.applyConfigPatch({
            portBindings: [{ port, protocol }],
        });

        if (!(await this.hasUsers())) {
            if (status.includes('RUNNING')) {
                await this.runMita(['stop']);
            }
            this.logger.log('Mieru is enabled but has no users yet; waiting for Remnawave sync.');
            return;
        }

        await this.ensureProxyRunning(status);
        this.logger.log(`Mieru server is enabled on ${protocol}:${port}.`);
    }

    public async addUser(username: string, password: string): Promise<void> {
        await this.addUsers([{ username, password }]);
    }

    public async addUsers(users: IMitaUserInput[]): Promise<void> {
        if (!this.isEnabled() || users.length === 0) {
            return;
        }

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

        await this.applyConfigPatch({ users: Array.from(byUsername.values()) });
        await this.ensureProxyRunning();
    }

    public async removeUsers(usernames: string[]): Promise<void> {
        if (!this.isEnabled()) {
            return;
        }

        const uniqueUsernames = Array.from(new Set(usernames.filter(Boolean)));
        if (uniqueUsernames.length === 0) {
            return;
        }

        await this.runMita(['delete', 'user', ...uniqueUsernames]);
        if (await this.hasUsers()) {
            await this.ensureProxyRunning();
        } else {
            const status = await this.runMita(['status']);
            if (status.includes('RUNNING')) {
                await this.runMita(['stop']);
            }
        }
    }

    public async getUserStats(reset: boolean): Promise<IMitaUserStat[]> {
        if (!this.isEnabled()) {
            return [];
        }

        await this.statsMutex.acquire();
        try {
            const metricsJson = await this.runMita(['get', 'metrics']);
            const metrics = JSON.parse(metricsJson) as IMitaMetrics;
            const current: IMitaStatsState = {};

            for (const [username, group] of Object.entries(metrics.users ?? {})) {
                const uplink = Number(group.UploadBytes ?? 0);
                const downlink = Number(group.DownloadBytes ?? 0);
                if (!Number.isFinite(uplink) || !Number.isFinite(downlink)) {
                    continue;
                }
                current[username] = {
                    uplink: Math.max(0, uplink),
                    downlink: Math.max(0, downlink),
                };
            }

            const previous = await this.readStatsState();
            const usernames = new Set([...Object.keys(current), ...Object.keys(previous)]);
            const result: IMitaUserStat[] = [];

            for (const username of usernames) {
                const now = current[username] ?? { uplink: 0, downlink: 0 };
                const before = previous[username] ?? { uplink: 0, downlink: 0 };
                const uplink =
                    now.uplink >= before.uplink ? now.uplink - before.uplink : now.uplink;
                const downlink =
                    now.downlink >= before.downlink ? now.downlink - before.downlink : now.downlink;

                if (uplink !== 0 || downlink !== 0) {
                    result.push({ username, uplink, downlink });
                }
            }

            if (reset) {
                await this.writeStatsState({ ...previous, ...current });
            }

            return result;
        } finally {
            this.statsMutex.release();
        }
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

    private async hasUsers(): Promise<boolean> {
        try {
            const content = await readFile(this.configFilePath, 'utf8');
            const config = JSON.parse(content) as { users?: unknown[] };
            return Array.isArray(config.users) && config.users.length > 0;
        } catch (error) {
            if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
                return false;
            }
            throw error;
        }
    }

    private async applyConfigPatch(patch: Record<string, unknown>): Promise<void> {
        const tempDirectory = await mkdtemp(join(tmpdir(), 'aexva-mita-'));
        const configPath = join(tempDirectory, 'patch.json');

        try {
            await writeFile(configPath, JSON.stringify(patch), { encoding: 'utf8', mode: 0o600 });
            await this.runMita(['apply', 'config', configPath]);
        } finally {
            await rm(tempDirectory, { recursive: true, force: true });
        }
    }

    private runMita(args: string[]): Promise<string> {
        return new Promise((resolve, reject) => {
            execFile(
                this.mitaBinary,
                args,
                { encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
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

    private async readStatsState(): Promise<IMitaStatsState> {
        try {
            const content = await readFile(this.statsStatePath, 'utf8');
            const parsed = JSON.parse(content) as IMitaStatsState;
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (error) {
            if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
                return {};
            }
            this.logger.error(`Unable to read Mieru traffic baseline: ${String(error)}`);
            throw error;
        }
    }

    private async writeStatsState(state: IMitaStatsState): Promise<void> {
        const tempPath = `${this.statsStatePath}.tmp`;
        await writeFile(tempPath, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
        await rename(tempPath, this.statsStatePath);
    }
}
