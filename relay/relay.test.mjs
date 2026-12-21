import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, copyFileSync } from 'node:fs';
import { request } from 'node:https';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { publicIPv4 } from './relay.mjs';

test('reject private, reserved and non-IPv4 targets', () => {
    for (const address of [
        '127.0.0.1',
        '10.0.0.1',
        '172.16.0.1',
        '169.254.169.254',
        '100.64.0.1',
        '192.168.1.1',
        '0.0.0.0',
        '224.1.1.1',
        'example.org',
        '::1',
    ]) {
        assert.equal(publicIPv4(address), false);
    }
    assert.equal(publicIPv4('8.8.8.8'), true);
});

test(
    'authenticated TLS provisioning and TCP/UDP forwarding to a fixed target',
    { timeout: 20000 },
    async (t) => {
        const dir = mkdtempSync(join(tmpdir(), 'aexva-relay-'));
        const password = 'a'.repeat(64);
        writeFileSync(join(dir, 'password'), password);
        if (process.env.RELAY_TEST_CERT_DIR) {
            for (const file of ['key.pem', 'cert.pem'])
                copyFileSync(join(process.env.RELAY_TEST_CERT_DIR, file), join(dir, file));
        } else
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
                    '/CN=127.0.0.1',
                    '-addext',
                    'subjectAltName=IP:127.0.0.1',
                    '-keyout',
                    join(dir, 'key.pem'),
                    '-out',
                    join(dir, 'cert.pem'),
                ],
                { stdio: 'ignore' },
            );
        const child = spawn(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                `import {startRelay} from "${new URL('./relay.mjs', import.meta.url)}"; startRelay({dir:${JSON.stringify(dir)},port:18443,controlPort:19443,username:'aexva',validateAddress: ip=>ip==='127.0.0.1'});`,
            ],
            { stdio: 'inherit' },
        );
        t.after(() => {
            child.kill();
            rmSync(dir, { recursive: true, force: true });
        });
        const tcp = createServer((socket) => socket.pipe(socket));
        tcp.listen(18444, '127.0.0.1');
        await once(tcp, 'listening');
        t.after(() => tcp.close());
        const udp = createSocket('udp4');
        udp.on('message', (data, peer) => udp.send(data, peer.port, peer.address));
        udp.bind(18444, '127.0.0.1');
        await once(udp, 'listening');
        t.after(() => udp.close());
        const route = {
            nodeUuid: '11111111-1111-1111-1111-111111111111',
            address: '127.0.0.1',
            port: 18444,
            protocol: 'TCP',
            entryPort: 18443,
        };
        const put = (route, auth = password) =>
            new Promise((resolve, reject) => {
                const req = request(
                    {
                        hostname: '127.0.0.1',
                        port: 19443,
                        path: '/v1/route',
                        method: 'PUT',
                        ca: readFileSync(join(dir, 'cert.pem')),
                        auth: 'aexva:' + auth,
                        timeout: 1000,
                    },
                    (res) => {
                        res.resume();
                        resolve(res.statusCode);
                    },
                );
                req.on('error', reject);
                req.on('timeout', () => req.destroy(Error('timeout')));
                req.end(JSON.stringify(route));
            });
        let ready = false;
        for (let i = 0; i < 30; i++) {
            try {
                assert.equal(await put(route, 'wrong'), 401);
                ready = true;
                break;
            } catch {
                await new Promise((r) => setTimeout(r, 100));
            }
        }
        assert.equal(ready, true);
        assert.equal(await put({ ...route, address: '8.8.8.8' }), 400);
        assert.equal(await put(route), 200);
        assert.equal(
            await put({ ...route, nodeUuid: '22222222-2222-2222-2222-222222222222' }),
            400,
        );
        const client = connect(18443, '127.0.0.1');
        t.after(() => client.destroy());
        await once(client, 'connect');
        client.write('tcp-test');
        assert.equal((await once(client, 'data'))[0].toString(), 'tcp-test');
        client.destroy();
        assert.equal(await put({ ...route, protocol: 'UDP' }), 200);
        const datagram = createSocket('udp4');
        t.after(() => datagram.close());
        datagram.send('udp-test', 18443, '127.0.0.1');
        assert.equal((await once(datagram, 'message'))[0].toString(), 'udp-test');
        assert.equal(JSON.parse(readFileSync(join(dir, 'route.json'))).protocol, 'UDP');
    },
);
