import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect as h2Connect } from 'node:http2';
import { stripTypeScriptTypes } from 'node:module';
import { createServer, connect as tcpConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const code = await readFile(
    new URL('../src/modules/naive/naive-config.ts', import.meta.url),
    'utf8',
);
const { buildNaiveLabConfig, buildNaiveNodeConfig, parseNaiveUserStats } = await import(
    'data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(code)).toString('base64')
);

// Minimal protobuf decoder limited to the upstream QueryStatsResponse/Stat schema.
function decodeStats(data) {
    function varint(buf, pos) {
        let n = 0n;
        for (let shift = 0n; shift < 70n && pos < buf.length; shift += 7n) {
            const b = buf[pos++];
            n |= BigInt(b & 127) << shift;
            if (!(b & 128)) return [n, pos];
        }
        throw new Error('Invalid protobuf varint');
    }
    function fields(buf) {
        const out = [];
        for (let i = 0; i < buf.length;) {
            let key;
            [key, i] = varint(buf, i);
            const tag = Number(key >> 3n);
            const wire = Number(key & 7n);
            let value;
            if (wire === 0) {
                [value, i] = varint(buf, i);
            } else if (wire === 2) {
                let length;
                [length, i] = varint(buf, i);
                const end = i + Number(length);
                assert.ok(end <= buf.length);
                value = buf.subarray(i, end);
                i = end;
            } else {
                throw new Error('Unexpected protobuf wire type');
            }
            out.push([tag, value]);
        }
        return out;
    }
    assert.equal(data[0], 0);
    assert.equal(data.readUInt32BE(1), data.length - 5);
    return fields(data.subarray(5))
        .filter(([tag]) => tag === 1)
        .map(([, bytes]) => {
            const f = new Map(fields(bytes));
            return { name: f.get(1).toString(), value: f.get(2) ?? 0n };
        });
}

async function queryStats(port, reset = false) {
    const client = h2Connect(`http://127.0.0.1:${port}`);
    client.on('error', () => {});
    try {
        const req = client.request({
            ':method': 'POST',
            ':path': '/v2ray.core.app.stats.command.StatsService/QueryStats',
            'content-type': 'application/grpc',
            te: 'trailers',
        });
        let status;
        const chunks = [];
        req.on('trailers', (headers) => {
            status = headers['grpc-status'];
        });
        req.on('response', (headers) => {
            status ??= headers['grpc-status'];
        });
        req.on('data', (chunk) => chunks.push(chunk));
        req.setTimeout(3000, () => req.destroy(new Error('Stats timeout')));
        req.end(reset ? Buffer.from([0, 0, 0, 0, 2, 16, 1]) : Buffer.alloc(5));
        await once(req, 'end');
        assert.equal(status, '0', 'stats RPC must succeed');
        return parseNaiveUserStats(decodeStats(Buffer.concat(chunks)));
    } finally {
        client.destroy();
    }
}

async function connectTunnel(port, targetPort, ca, username, password, payload) {
    const client = h2Connect(`https://127.0.0.1:${port}`, { ca, servername: 'localhost' });
    client.on('error', () => {});
    try {
        const req = client.request(
            {
                ':method': 'CONNECT',
                ':authority': `127.0.0.1:${targetPort}`,
                padding: 'lab-smoke-test-padding',
                'proxy-authorization':
                    'Basic ' + Buffer.from(username + ':' + password).toString('base64'),
            },
            { endStream: false },
        );
        req.setTimeout(3000, () => req.destroy(new Error('Tunnel timeout')));
        const [headers] = await once(req, 'response');
        if (headers[':status'] !== 200 || !payload) {
            req.close();
            return { status: headers[':status'] };
        }
        // Naive pads the first eight records; this small fixture sends exactly one.
        const frame = Buffer.alloc(3 + payload.length);
        frame.writeUInt16BE(payload.length);
        payload.copy(frame, 3);
        req.write(frame);
        let received = Buffer.alloc(0);
        for await (const chunk of req) {
            received = Buffer.concat([received, chunk]);
            if (
                received.length >= 3 &&
                received.length >= 3 + received.readUInt16BE(0) + received[2]
            )
                break;
        }
        assert.equal(received.readUInt16BE(0), payload.length);
        assert.deepEqual(received.subarray(3, 3 + payload.length), payload);
        return { status: headers[':status'] };
    } finally {
        client.destroy();
    }
}

async function waitReady(port, proc) {
    for (let i = 0; i < 50; i++) {
        if (proc.exitCode !== null) throw new Error('sing-box exited early');
        const socket = tcpConnect(port, '127.0.0.1');
        try {
            await once(socket, 'connect');
            return;
        } catch {
            await delay(100);
        } finally {
            socket.destroy();
        }
    }
    throw new Error('sing-box did not become ready');
}

test(
    'real Naive TLS/H2 auth, echo traffic, user statistics and revocation',
    {
        skip: !process.env.SING_BOX_BINARY,
        timeout: 30000,
    },
    async () => {
        const dir = await mkdtemp(join(tmpdir(), 'aexva-naive-'));
        const sockets = new Set();
        const echo = createServer((socket) => {
            sockets.add(socket);
            socket.on('close', () => sockets.delete(socket));
            socket.on('error', () => {});
            socket.pipe(socket);
        });
        let proc;
        const persistent = process.env.AEXVA_TEST_PERSISTENCE === '1';
        const statePath = join(dir, 'stats.json');
        async function stop(signal = 'SIGTERM') {
            if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
            const closed = once(proc, 'exit');
            proc.kill(signal);
            await closed;
        }
        try {
            echo.listen(0, '127.0.0.1');
            await once(echo, 'listening');
            const settings = {
                listenPort: 18446,
                statsPort: 18447,
                targetPort: echo.address().port,
                certificatePath: join(dir, 'cert.pem'),
                keyPath: join(dir, 'key.pem'),
            };
            execFileSync(
                'openssl',
                [
                    'req',
                    '-x509',
                    '-newkey',
                    'rsa:2048',
                    '-nodes',
                    '-days',
                    '1',
                    '-subj',
                    '/CN=localhost',
                    '-addext',
                    'subjectAltName=DNS:localhost',
                    '-keyout',
                    settings.keyPath,
                    '-out',
                    settings.certificatePath,
                ],
                { stdio: 'ignore' },
            );
            const ca = await readFile(settings.certificatePath);
            const first = { username: '42', password: 'fixture-only-42' };
            const second = { username: '43', password: 'fixture-only-43' };
            const nodeConfig = buildNaiveNodeConfig(settings, [first, second]);
            const nodePath = join(dir, 'node-config.json');
            await writeFile(nodePath, JSON.stringify(nodeConfig), { mode: 0o600 });
            execFileSync(process.env.SING_BOX_BINARY, ['check', '-c', nodePath], {
                stdio: 'inherit',
            });
            async function start(users) {
                const path = join(dir, 'config.json');
                await writeFile(path, JSON.stringify(buildNaiveLabConfig(settings, users)), {
                    mode: 0o600,
                });
                execFileSync(process.env.SING_BOX_BINARY, ['check', '-c', path], {
                    stdio: 'inherit',
                });
                proc = spawn(process.env.SING_BOX_BINARY, ['run', '-c', path], {
                    stdio: 'inherit',
                    env: {
                        ...process.env,
                        ...(persistent ? { AEXVA_STATS_STATE_FILE: statePath } : {}),
                    },
                });
                await waitReady(settings.listenPort, proc);
            }
            await start([first, second]);
            const payload = Buffer.from('AEXVA isolated echo fixture');
            assert.equal(
                (await connectTunnel(settings.listenPort, settings.targetPort, ca, '42', 'wrong'))
                    .status,
                407,
            );
            assert.equal(
                (
                    await connectTunnel(
                        settings.listenPort,
                        settings.targetPort,
                        ca,
                        first.username,
                        first.password,
                        payload,
                    )
                ).status,
                200,
            );
            const stats = await queryStats(settings.statsPort);
            const stat = stats.find((x) => x.username === first.username);
            assert.ok(stat && stat.uplink >= payload.length && stat.downlink >= payload.length);
            assert.ok(
                !stats.some((x) => x.username === second.username && (x.uplink || x.downlink)),
            );
            await stop();
            await start([second]);
            assert.equal(
                (
                    await connectTunnel(
                        settings.listenPort,
                        settings.targetPort,
                        ca,
                        first.username,
                        first.password,
                    )
                ).status,
                407,
            );
            assert.equal(
                (
                    await connectTunnel(
                        settings.listenPort,
                        settings.targetPort,
                        ca,
                        second.username,
                        second.password,
                        payload,
                    )
                ).status,
                200,
            );
            if (persistent) {
                const restored = await queryStats(settings.statsPort);
                await assert.rejects(
                    queryStats(settings.statsPort, true),
                    /stats RPC must succeed/,
                );
                assert.deepEqual(
                    await queryStats(settings.statsPort),
                    restored,
                    'reset request must not destroy counters',
                );
                const firstAfter = restored.find((x) => x.username === first.username);
                assert.deepEqual(firstAfter, stat, 'revocation must not erase the old counters');
                const secondAfter = restored.find((x) => x.username === second.username);
                assert.ok(
                    secondAfter &&
                        secondAfter.uplink >= payload.length &&
                        secondAfter.downlink >= payload.length,
                );
                // The returned RPC snapshot must already be durable, regardless of
                // when the periodic checkpoint last ran. Kill immediately after it.
                const checkpoint = JSON.parse(await readFile(statePath, 'utf8'));
                for (const user of restored) {
                    assert.equal(
                        checkpoint.counters[`user>>>${user.username}>>>traffic>>>uplink`] ?? 0,
                        user.uplink,
                    );
                    assert.equal(
                        checkpoint.counters[`user>>>${user.username}>>>traffic>>>downlink`] ?? 0,
                        user.downlink,
                    );
                }
                await stop('SIGKILL');
                await start([second]);
                assert.deepEqual(await queryStats(settings.statsPort), restored);
                assert.equal(
                    (
                        await connectTunnel(
                            settings.listenPort,
                            settings.targetPort,
                            ca,
                            first.username,
                            first.password,
                        )
                    ).status,
                    407,
                );
            }
        } finally {
            await stop();
            for (const socket of sockets) socket.destroy();
            echo.close();
            await rm(dir, { recursive: true, force: true });
        }
    },
);

test(
    'dynamic Naive: one engine, live stream revocation, unaffected account and cumulative usage',
    {
        skip: process.env.AEXVA_TEST_PERSISTENCE !== '1' || !process.env.SING_BOX_BINARY,
        timeout: 30000,
    },
    async () => {
        const { request } = await import('node:http');
        const dir = await mkdtemp(join(tmpdir(), 'aexva-dynamic-'));
        const controlPath = join(dir, 'control.sock');
        const sockets = new Set();
        const echo = createServer((s) => {
            sockets.add(s);
            s.on('error', () => {});
            s.on('close', () => sockets.delete(s));
            s.pipe(s);
        });
        let proc, client;
        const accounts = [
            { username: '51', password: 'fixture-one' },
            { username: '52', password: 'fixture-two' },
            { username: '53', password: 'fixture-three' },
        ];
        async function control(method, users) {
            return new Promise((resolve, reject) => {
                const body = users === undefined ? undefined : JSON.stringify(users);
                const req = request(
                    {
                        socketPath: controlPath,
                        path: '/users',
                        method,
                        headers:
                            body === undefined
                                ? {}
                                : {
                                      'content-type': 'application/json',
                                      'content-length': Buffer.byteLength(body),
                                  },
                    },
                    (res) => {
                        let data = '';
                        res.on('data', (x) => (data += x));
                        res.on('end', () =>
                            resolve({
                                status: res.statusCode,
                                data: data ? JSON.parse(data) : null,
                            }),
                        );
                    },
                );
                req.setTimeout(3000, () => req.destroy(new Error('control timeout')));
                req.on('error', reject);
                req.end(body);
            });
        }
        function open(account) {
            const stream = client.request(
                {
                    ':method': 'CONNECT',
                    ':authority': `127.0.0.1:${echo.address().port}`,
                    padding: 'dynamic-fixture',
                    'proxy-authorization':
                        'Basic ' +
                        Buffer.from(account.username + ':' + account.password).toString('base64'),
                },
                { endStream: false },
            );
            stream.on('error', () => {});
            stream.setTimeout(5000, () => stream.destroy());
            return stream;
        }
        async function exchange(stream, text) {
            const payload = Buffer.from(text);
            const frame = Buffer.alloc(3 + payload.length);
            frame.writeUInt16BE(payload.length);
            payload.copy(frame, 3);
            const response = new Promise((resolve, reject) => {
                let buf = Buffer.alloc(0);
                const timer = setTimeout(() => {
                    stream.off('data', read);
                    reject(new Error('live echo timeout'));
                }, 2500);
                function read(chunk) {
                    buf = Buffer.concat([buf, chunk]);
                    if (buf.length >= 3 && buf.length >= 3 + buf.readUInt16BE(0) + buf[2]) {
                        clearTimeout(timer);
                        stream.off('data', read);
                        resolve(buf.subarray(3, 3 + buf.readUInt16BE(0)));
                    }
                }
                stream.on('data', read);
            });
            stream.write(frame);
            assert.deepEqual(await response, payload);
        }
        try {
            echo.listen(0, '127.0.0.1');
            await once(echo, 'listening');
            const settings = {
                listenPort: 18448,
                statsPort: 18449,
                targetPort: echo.address().port,
                certificatePath: join(dir, 'cert.pem'),
                keyPath: join(dir, 'key.pem'),
            };
            execFileSync(
                'openssl',
                [
                    'req',
                    '-x509',
                    '-newkey',
                    'rsa:2048',
                    '-nodes',
                    '-days',
                    '1',
                    '-subj',
                    '/CN=localhost',
                    '-addext',
                    'subjectAltName=DNS:localhost',
                    '-keyout',
                    settings.keyPath,
                    '-out',
                    settings.certificatePath,
                ],
                { stdio: 'ignore' },
            );
            const ca = await readFile(settings.certificatePath);
            const path = join(dir, 'config.json');
            await writeFile(path, JSON.stringify(buildNaiveLabConfig(settings, [], true)), {
                mode: 0o600,
            });
            const env = {
                ...process.env,
                AEXVA_STATS_STATE_FILE: join(dir, 'stats.json'),
                AEXVA_NAIVE_CONTROL_SOCKET: controlPath,
            };
            execFileSync(process.env.SING_BOX_BINARY, ['check', '-c', path], {
                env,
                stdio: 'inherit',
            });
            proc = spawn(process.env.SING_BOX_BINARY, ['run', '-c', path], {
                env,
                stdio: 'inherit',
            });
            await waitReady(settings.listenPort, proc);
            assert.equal(
                (
                    await connectTunnel(
                        settings.listenPort,
                        settings.targetPort,
                        ca,
                        accounts[0].username,
                        accounts[0].password,
                    )
                ).status,
                407,
            );
            assert.equal((await control('PUT', accounts.slice(0, 2))).status, 204);
            client = h2Connect(`https://127.0.0.1:${settings.listenPort}`, {
                ca,
                servername: 'localhost',
            });
            client.on('error', () => {});
            const a = open(accounts[0]),
                b = open(accounts[1]);
            const [aHeaders, bHeaders] = await Promise.all([
                once(a, 'response'),
                once(b, 'response'),
            ]);
            assert.equal(aHeaders[0][':status'], 200);
            assert.equal(bHeaders[0][':status'], 200);
            await exchange(a, 'a-first');
            await exchange(b, 'b-first');
            assert.deepEqual((await control('GET')).data.active, ['51', '52']);
            // A bad snapshot must not affect existing authorization.
            const invalid = await new Promise((resolve, reject) => {
                const q = request(
                    { socketPath: controlPath, path: '/users', method: 'PUT' },
                    (r) => {
                        r.resume();
                        r.on('end', () => resolve(r.statusCode));
                    },
                );
                q.on('error', reject);
                q.end(JSON.stringify([accounts[0], accounts[0]]));
            });
            assert.equal(invalid, 400);
            await exchange(b, 'b-still-open');
            const closed = new Promise((resolve) => a.once('close', resolve));
            assert.equal((await control('PUT', accounts.slice(1))).status, 204);
            await Promise.race([
                closed,
                delay(2500).then(() => {
                    throw new Error('revoked stream stayed open');
                }),
            ]);
            assert.equal(
                (
                    await connectTunnel(
                        settings.listenPort,
                        settings.targetPort,
                        ca,
                        accounts[0].username,
                        accounts[0].password,
                    )
                ).status,
                407,
            );
            await exchange(b, 'b-after-revoke');
            const c = open(accounts[2]);
            assert.equal((await once(c, 'response'))[0][':status'], 200);
            await exchange(c, 'c-new');
            assert.deepEqual((await control('GET')).data.active, ['52', '53']);
            const stats = await queryStats(settings.statsPort);
            for (const user of accounts) {
                const stat = stats.find((x) => x.username === user.username);
                assert.ok(stat?.uplink > 0 && stat?.downlink > 0);
            }
            const bClosed = new Promise((resolve) => b.once('close', resolve));
            const cClosed = new Promise((resolve) => c.once('close', resolve));
            assert.equal((await control('PUT', [])).status, 204);
            await Promise.race([
                Promise.all([bClosed, cClosed]),
                delay(2500).then(() => {
                    throw new Error('empty revoke stayed open');
                }),
            ]);
            assert.deepEqual((await control('GET')).data.active, []);
            assert.equal(proc.exitCode, null);
            assert.equal((await control('PUT', [accounts[0]])).status, 204);
            assert.equal(
                (
                    await connectTunnel(
                        settings.listenPort,
                        settings.targetPort,
                        ca,
                        accounts[0].username,
                        accounts[0].password,
                        Buffer.from('restore'),
                    )
                ).status,
                200,
            );
            assert.ok(
                (await queryStats(settings.statsPort)).find((x) => x.username === '51').uplink >
                    stats.find((x) => x.username === '51').uplink,
            );
        } finally {
            client?.destroy();
            if (proc && proc.exitCode === null && proc.signalCode === null) {
                const exited = once(proc, 'exit');
                proc.kill('SIGTERM');
                await exited;
            }
            for (const s of sockets) s.destroy();
            echo.close();
            await rm(dir, { recursive: true, force: true });
        }
    },
);
