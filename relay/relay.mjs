import { timingSafeEqual } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { createServer } from 'node:https';
import { createServer as tcpServer, connect, isIPv4 } from 'node:net';
import { pathToFileURL } from 'node:url';

export function publicIPv4(ip) {
    if (!isIPv4(ip)) return false;
    const [a, b, c] = ip.split('.').map(Number);
    return (
        a > 0 &&
        a < 224 &&
        !(
            a === 10 ||
            a === 127 ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127) ||
            (a === 198 && (b === 18 || b === 19)) ||
            (a === 192 && b === 0) ||
            (a === 198 && b === 51 && c === 100) ||
            (a === 203 && b === 0 && c === 113)
        )
    );
}
// The address policy is injectable only by code (for isolated loopback tests).
export function startRelay({ dir, port, controlPort, username, validateAddress = publicIPv4 }) {
    const password = readFileSync(dir + '/password', 'utf8').trim();
    const validPort = (p) => Number.isInteger(p) && p >= 1024 && p <= 65535;
    if (!validPort(port) || !validPort(controlPort) || port === controlPort || password.length < 32)
        throw Error('Invalid relay configuration');

    const validRoute = (r) =>
        r &&
        /^[0-9a-f-]{36}$/i.test(r.nodeUuid) &&
        validateAddress(r.address) &&
        Number.isInteger(r.port) &&
        r.port >= 1 &&
        r.port <= 65535 &&
        ['TCP', 'UDP'].includes(r.protocol) &&
        r.entryPort === port;
    let route = null;
    const file = dir + '/route.json';
    if (existsSync(file)) {
        route = JSON.parse(readFileSync(file, 'utf8'));
        if (!validRoute(route)) throw Error('Invalid persisted route');
    }
    const sessions = new Map();
    const connections = new Set();
    const dropSessions = () => {
        for (const session of sessions.values()) session.socket.close();
        sessions.clear();
        for (const socket of connections) socket.destroy();
    };
    const tcp = tcpServer((client) => {
        if (!route || route.protocol !== 'TCP' || connections.size >= 512) return client.destroy();
        connections.add(client);
        const target = connect(route.port, route.address);
        const close = () => {
            client.destroy();
            target.destroy();
            connections.delete(client);
        };
        client.on('error', close).on('close', close).setTimeout(120000, close);
        target.on('error', close).on('close', close).setTimeout(120000, close);
        client.pipe(target);
        target.pipe(client);
    });
    const udp = createSocket('udp4');
    udp.on('message', (message, peer) => {
        if (!route || route.protocol !== 'UDP') return;
        const key = peer.address + ':' + peer.port;
        let session = sessions.get(key);
        if (!session) {
            if (sessions.size >= 512) return;
            const socket = createSocket('udp4');
            const destination = route;
            session = { socket, last: Date.now(), connected: false };
            sessions.set(key, session);
            socket.on('error', () => {
                if (sessions.get(key) === session) {
                    sessions.delete(key);
                    socket.close();
                }
            });
            socket.on('message', (data) => {
                session.last = Date.now();
                udp.send(data, peer.port, peer.address, () => {});
            });
            socket.connect(destination.port, destination.address, () => {
                if (sessions.get(key) !== session) return;
                session.connected = true;
                socket.send(message, () => {});
            });
            return;
        }
        session.last = Date.now();
        if (session.connected) session.socket.send(message, () => {});
    });
    setInterval(() => {
        for (const [key, s] of sessions)
            if (Date.now() - s.last > 60000) {
                sessions.delete(key);
                s.socket.close();
            }
    }, 15000).unref();
    const expected = Buffer.from(
        'Basic ' + Buffer.from(username + ':' + password).toString('base64'),
    );
    const api = createServer(
        {
            cert: readFileSync(dir + '/cert.pem'),
            key: readFileSync(dir + '/key.pem'),
        },
        async (req, res) => {
            const reply = (status, obj) => {
                res.writeHead(status, { 'content-type': 'application/json' });
                res.end(JSON.stringify(obj));
            };
            const auth = Buffer.from(req.headers.authorization || '');
            if (auth.length !== expected.length || !timingSafeEqual(auth, expected))
                return reply(401, { ok: false });
            if (req.url !== '/v1/route' || req.method !== 'PUT') return reply(404, { ok: false });
            try {
                let data = '';
                for await (const chunk of req) {
                    data += chunk;
                    if (data.length > 4096) {
                        req.destroy();
                        return;
                    }
                }
                const next = JSON.parse(data);
                if (!validRoute(next) || (route && route.nodeUuid !== next.nodeUuid))
                    return reply(400, { ok: false });
                const normalized = {
                    nodeUuid: next.nodeUuid,
                    address: next.address,
                    port: next.port,
                    protocol: next.protocol,
                    entryPort: next.entryPort,
                };
                writeFileSync(file + '.tmp', JSON.stringify(normalized), { mode: 0o600 });
                renameSync(file + '.tmp', file);
                if (JSON.stringify(route) !== JSON.stringify(normalized)) dropSessions();
                route = normalized;
                reply(200, { ok: true });
            } catch {
                reply(400, { ok: false });
            }
        },
    );
    api.requestTimeout = 10000;
    api.headersTimeout = 5000;
    tcp.on('error', () => process.exit(1));
    udp.on('error', () => process.exit(1));
    api.on('error', () => process.exit(1));
    tcp.listen(port, '0.0.0.0');
    udp.bind(port, '0.0.0.0');
    api.listen(controlPort, '0.0.0.0');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    startRelay({
        dir: process.env.RELAY_STATE_DIR || '/state',
        port: Number(process.env.RELAY_DATA_PORT),
        controlPort: Number(process.env.RELAY_CONTROL_PORT || 9443),
        username: process.env.RELAY_USER || 'aexva',
    });
}
