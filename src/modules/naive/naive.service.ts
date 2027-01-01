import type { NaiveCumulativeUser } from './naive-accounting';

import { getSemaphore } from '@henrygd/semaphore';
import { ChildProcess, execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { Injectable, OnApplicationShutdown } from '@nestjs/common';

import { TypedConfigService } from '@common/config/app-config/typed-config.service';
import { protocolHealth, type NativeProtocolHealth } from '@common/utils/native-protocol-health';

import { buildNaiveNodeConfig, NaiveUser } from './naive-config';

const run = promisify(execFile);
type Binding = {
    tag: string;
    port: number;
    min?: '1.2' | '1.3';
    max?: '1.2' | '1.3';
    server?: import('../mita/native-protocol-options').NaiveServerOptions;
};

@Injectable()
export class NaiveService implements OnApplicationShutdown {
    private readonly lock = getSemaphore();
    private readonly binary = '/usr/local/bin/sing-box';
    private readonly stateDir = '/var/lib/naive';
    private readonly statsPort = 18447;
    private users = new Map<string, string>();
    private binding: Binding | null = null;
    private child: ChildProcess | null = null;
    private digest = '';
    private get controlPath() {
        return join(this.stateDir, 'control.sock');
    }
    private synchronized = false;

    constructor(private readonly config: TypedConfigService) {}

    public isNaiveTag(tag: string): boolean {
        return this.binding?.tag === tag;
    }
    public async getProtocolHealth(): Promise<NativeProtocolHealth> {
        if (!this.config.get('NAIVE_ENABLED')) return 'disabled';
        await this.lock.acquire();
        try {
            if (!this.synchronized) return 'sync-required';
            if (!this.binding) return 'disabled';
            if (!this.child) {
                this.synchronized = false;
                return 'sync-required';
            }
            await this.control('GET', undefined, 3000);
            return protocolHealth(true, true, true, this.users.size > 0, true);
        } catch {
            this.synchronized = false;
            await this.stopChild();
            return 'sync-required';
        } finally {
            this.lock.release();
        }
    }

    public isReady(): boolean {
        return (
            !this.config.get('NAIVE_ENABLED') ||
            (this.synchronized && (!this.binding || this.child !== null))
        );
    }

    public async syncUsers(users: NaiveUser[], binding: Binding | null): Promise<void> {
        if (!this.config.get('NAIVE_ENABLED')) {
            if (binding) throw new Error('Naive inbound requires NAIVE_ENABLED=true on this node');
            return;
        }
        await this.lock.acquire();
        try {
            this.binding = binding;
            const next = new Map<string, string>();
            for (const user of binding ? users : []) {
                if (next.has(user.username) && next.get(user.username) !== user.password)
                    throw new Error('Conflicting Naive account');
                next.set(user.username, user.password);
            }
            await this.replace(next);
        } catch (error) {
            this.synchronized = false;
            await this.stopChild();
            throw error;
        } finally {
            this.lock.release();
        }
    }

    /** Each touched user is either explicitly granted or revoked. Apply the full
     * change atomically; only revoked or changed accounts lose active streams. */
    public async reconcile(users: NaiveUser[], revoke: string[]): Promise<void> {
        if (!this.config.get('NAIVE_ENABLED') || !this.binding) return;
        await this.lock.acquire();
        try {
            if (!this.synchronized) throw new Error('Naive is waiting for full authorization sync');
            const next = new Map(this.users);
            for (const id of revoke) next.delete(id);
            for (const user of users) next.set(user.username, user.password);
            await this.replace(next);
        } catch (error) {
            this.synchronized = false;
            await this.stopChild();
            throw error;
        } finally {
            this.lock.release();
        }
    }

    private async replace(next: Map<string, string>): Promise<void> {
        const binding = this.binding;
        if (!binding) {
            await this.stopChild();
            this.users = next;
            this.digest = '';
            this.synchronized = true;
            return;
        }
        const config = buildNaiveNodeConfig(
            {
                listenPort: binding.port,
                tlsMinVersion: binding.min,
                tlsMaxVersion: binding.max,
                serverOptions: binding.server,
                statsPort: this.statsPort,
                certificatePath: this.config.get('NAIVE_CERT_PATH'),
                keyPath: this.config.get('NAIVE_KEY_PATH'),
            },
            [],
            true,
        );
        const json = JSON.stringify(config);
        const digest = createHash('sha256').update(json).digest('hex');
        if (this.child && this.digest === digest) {
            await this.control(
                'PUT',
                Array.from(next, ([username, password]) => ({ username, password })),
            );
            this.users = next;
            this.synchronized = true;
            return;
        }
        await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
        await chmod(this.stateDir, 0o700);
        const path = join(this.stateDir, 'config.json');
        await writeFile(path, json, { mode: 0o600 });
        try {
            await run(this.binary, ['check', '-c', path], {
                timeout: 10000,
                env: { ...process.env, AEXVA_NAIVE_CONTROL_SOCKET: this.controlPath },
            });
        } catch {
            throw new Error('Naive configuration check failed');
        }
        // Only a listener configuration change requires engine replacement.
        await this.stopChild();
        await rm(this.controlPath, { force: true });
        const child = spawn(this.binary, ['run', '-c', path], {
            stdio: 'ignore',
            env: {
                ...process.env,
                AEXVA_STATS_STATE_FILE: join(this.stateDir, 'stats.json'),
                AEXVA_NAIVE_CONTROL_SOCKET: this.controlPath,
            },
        });
        this.child = child;
        child.once('error', () => {
            if (this.child === child) {
                this.child = null;
                this.synchronized = false;
            }
        });
        child.once('exit', () => {
            if (this.child === child) {
                this.child = null;
                this.synchronized = false;
            }
        });
        for (let i = 0; i < 50; i++) {
            if (this.child !== child) throw new Error('Naive engine exited before readiness');
            const socket = connect(this.statsPort, '127.0.0.1');
            socket.setTimeout(300, () => socket.destroy(new Error('timeout')));
            try {
                await once(socket, 'connect');
                await this.control(
                    'PUT',
                    Array.from(next, ([username, password]) => ({ username, password })),
                );
                this.users = next;
                this.digest = digest;
                this.synchronized = true;
                return;
            } catch {
                await delay(100);
            } finally {
                socket.destroy();
            }
        }
        throw new Error('Naive engine readiness timeout');
    }

    private async control(
        method: 'GET' | 'PUT',
        users?: NaiveUser[],
        timeout = 15000,
    ): Promise<string[]> {
        return new Promise((resolve, reject) => {
            const body = users === undefined ? undefined : JSON.stringify(users);
            const req = request(
                {
                    socketPath: this.controlPath,
                    path: '/users',
                    method,
                    headers:
                        body === undefined
                            ? {}
                            : {
                                  'Content-Type': 'application/json',
                                  'Content-Length': Buffer.byteLength(body),
                              },
                },
                (res) => {
                    let data = '';
                    res.setEncoding('utf8');
                    res.on('data', (chunk) => {
                        data += chunk;
                        if (data.length > 2_000_000)
                            res.destroy(new Error('Naive control response too large'));
                    });
                    res.on('error', reject);
                    res.on('end', () => {
                        if (method === 'PUT' && res.statusCode === 204) {
                            resolve([]);
                            return;
                        }
                        if (method === 'GET' && res.statusCode === 200) {
                            try {
                                const active = JSON.parse(data).active;
                                if (
                                    !Array.isArray(active) ||
                                    active.some(
                                        (x) => typeof x !== 'string' || !/^[1-9]\d{0,18}$/.test(x),
                                    )
                                )
                                    throw new Error('Invalid active users');
                                resolve(active);
                                return;
                            } catch (error) {
                                reject(error);
                                return;
                            }
                        }
                        reject(new Error('Naive control request failed'));
                    });
                },
            );
            req.setTimeout(timeout, () => req.destroy(new Error('Naive control timeout')));
            req.on('error', reject);
            req.end(body);
        });
    }

    public async getActiveUsers(): Promise<string[]> {
        if (!this.config.get('NAIVE_ENABLED') || !this.child) return [];
        return this.control('GET');
    }

    private async stopChild(): Promise<void> {
        const child = this.child;
        if (!child) return;
        this.child = null;
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exit = once(child, 'exit').catch(() => undefined);
        child.kill('SIGTERM');
        await Promise.race([exit, delay(5000)]);
        if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
            await exit;
        }
    }

    public async stop(): Promise<void> {
        await this.lock.acquire();
        try {
            this.synchronized = false;
            await this.stopChild();
            this.users.clear();
            this.binding = null;
        } finally {
            this.lock.release();
        }
    }
    public async onApplicationShutdown(): Promise<void> {
        await this.stop();
    }

    /** Only return atomic durable checkpoints; the stats file has no credentials.
     * JSON source tokens preserve 64-bit precision, even above MAX_SAFE_INTEGER. */
    public async getCumulativeUsers(): Promise<NaiveCumulativeUser[]> {
        if (!this.config.get('NAIVE_ENABLED')) return [];
        let raw: string;
        try {
            raw = await readFile(join(this.stateDir, 'stats.json'), 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !this.child) return [];
            throw error;
        }
        const data = JSON.parse(raw, (key, value, context?: { source?: string }) => {
            if (!key.startsWith('user>>>')) return value;
            if (typeof value !== 'number' || !context?.source || !/^\d+$/.test(context.source))
                throw new Error('Invalid Naive checkpoint counter');
            return context.source;
        }) as { version: number; counters: Record<string, string> };
        if (data.version !== 1 || !data.counters || typeof data.counters !== 'object')
            throw new Error('Invalid Naive checkpoint');
        const result = new Map<string, NaiveCumulativeUser>();
        for (const [name, value] of Object.entries(data.counters)) {
            const match = /^user>>>([1-9]\d*)>>>traffic>>>(uplink|downlink)$/.exec(name);
            if (!match) continue;
            const id = match[1];
            const user = result.get(id) ?? { username: id, uplink: '0', downlink: '0' };
            if (match[2] === 'uplink') user.uplink = value;
            else user.downlink = value;
            result.set(id, user);
        }
        return Array.from(result.values());
    }
}
