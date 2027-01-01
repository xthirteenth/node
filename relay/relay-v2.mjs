import { timingSafeEqual } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { createServer } from 'node:https';
import { createServer as tcpServer, connect, isIPv4 } from 'node:net';
import { pathToFileURL } from 'node:url';

const validPort = p => Number.isInteger(p) && p >= 1 && p <= 65535;
const routeKey = (protocol, port) => `${protocol}:${port}`;
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);

// Every listener and target is pinned by the operator at installation, not by an API caller.
export function startRelayV2({ dir, ports, exitPorts = ports, controlPort, targetAddress, bindAddress = '0.0.0.0', controlAddress = '0.0.0.0', controlAllowedIPv4 }) {
    if (controlAllowedIPv4 && !isIPv4(controlAllowedIPv4)) throw Error('Invalid control source address');
    const token = readFileSync(`${dir}/token`, 'utf8').trim();
    const allow = new Map(ports.map(({ protocol, port }) => [routeKey(protocol, port), { protocol, port }]));
    const exitAllow = new Set(exitPorts.map(({ protocol, port }) => routeKey(protocol, port)));
    if (!/^[a-f0-9]{64}$/.test(token) || !isIPv4(targetAddress) || !validPort(controlPort) ||
        !ports.length || ports.length > 64 || ports.some(p => !['TCP', 'UDP'].includes(p.protocol) || !validPort(p.port) || p.port === controlPort) || allow.size !== ports.length) {
        throw Error('Invalid relay configuration');
    }
    if (!exitPorts.length || exitPorts.length > 64 || exitAllow.size !== exitPorts.length || exitPorts.some(p => !['TCP','UDP'].includes(p.protocol) || !validPort(p.port))) throw Error('Invalid exit port allowlist');
    const statePath = `${dir}/routes-v2.json`;
    let nodeUuid = null;
    let routes = new Map();
    const normalize = body => {
        if (!body || !uuid(body.nodeUuid) || (nodeUuid && nodeUuid !== body.nodeUuid) || !Array.isArray(body.routes) || body.routes.length > allow.size) throw Error('Invalid route set');
        const next = new Map();
        for (const r of body.routes) {
            if (!r || r.address !== targetAddress || !validPort(r.port) || !validPort(r.entryPort) || !['TCP', 'UDP'].includes(r.protocol)) throw Error('Invalid route');
            const key = routeKey(r.protocol, r.entryPort);
            if (!allow.has(key) || !exitAllow.has(routeKey(r.protocol,r.port)) || next.has(key)) throw Error('Listener or exit port not allowed or duplicate');
            next.set(key, { address: targetAddress, port: r.port, protocol: r.protocol, entryPort: r.entryPort });
        }
        return { nodeUuid: body.nodeUuid, routes: next };
    };
    if (existsSync(statePath)) {
        const saved = normalize(JSON.parse(readFileSync(statePath, 'utf8')));
        nodeUuid = saved.nodeUuid; routes = saved.routes;
    }
    const resources = [];
    const sessions = new Map();
    const connections = new Set();
    function closeSession(key) {
        const s = sessions.get(key);
        if (!s) return;
        sessions.delete(key);
        try { s.socket.close(); } catch { /* socket may still be binding */ }
    }
    function dropTraffic() {
        for (const key of sessions.keys()) closeSession(key);
        for (const client of connections) client.destroy();
    }
    const expire = setInterval(() => {
        for (const [key, s] of sessions) if (Date.now() - s.last > 60000) closeSession(key);
    }, 10000);
    expire.unref();
    for (const [key, { protocol, port }] of allow) {
        if (protocol === 'TCP') {
            const listener = tcpServer(client => {
                const r = routes.get(key);
                if (!r || connections.size >= 2048) return client.destroy();
                connections.add(client);
                const target = connect(r.port, r.address);
                const close = () => { connections.delete(client); client.destroy(); target.destroy(); };
                client.on('error', close).on('close', close).setTimeout(120000, close);
                target.on('error', close).on('close', close).setTimeout(120000, close);
                client.pipe(target); target.pipe(client);
            });
            listener.on('error', err => { console.error('TCP bind failed:', err.code); process.exit(1); });
            listener.listen(port, bindAddress);
            resources.push(listener);
        } else {
            const listener = createSocket('udp4');
            listener.on('error', err => { console.error('UDP bind failed:', err.code); process.exit(1); });
            listener.on('message', (message, peer) => {
                const r = routes.get(key);
                if (!r) return;
                const sk = `${key}:${peer.address}:${peer.port}`;
                let s = sessions.get(sk);
                if (!s) {
                    if (sessions.size >= 2048) return;
                    const socket = createSocket('udp4');
                    s = { socket, last: Date.now(), ready: false };
                    sessions.set(sk, s);
                    socket.on('error', () => { if (sessions.get(sk) === s) closeSession(sk); });
                    socket.on('message', data => {
                        if (sessions.get(sk) !== s) return;
                        s.last = Date.now(); listener.send(data, peer.port, peer.address, () => {});
                    });
                    socket.connect(r.port, r.address, () => {
                        if (sessions.get(sk) !== s) return;
                        s.ready = true; socket.send(message, () => {});
                    });
                    return;
                }
                s.last = Date.now();
                if (s.ready) s.socket.send(message, () => {});
            });
            listener.bind(port, bindAddress);
            resources.push(listener);
        }
    }
    const expected = Buffer.from(`Bearer ${token}`);
    const api = createServer({ cert: readFileSync(`${dir}/cert.pem`), key: readFileSync(`${dir}/key.pem`) }, async (req, res) => {
        const reply = (status, obj) => { res.writeHead(status, {'content-type':'application/json'}); res.end(JSON.stringify(obj)); };
        const remote = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
        if (controlAllowedIPv4 && remote !== controlAllowedIPv4) return reply(403, {ok:false});
        const got = Buffer.from(req.headers.authorization || '');
        if (got.length !== expected.length || !timingSafeEqual(got, expected)) return reply(401, {ok:false});
        if (req.url !== '/v2/routes' || req.method !== 'PUT') return reply(404, {ok:false});
        try {
            const chunks = []; let length = 0;
            for await (const chunk of req) {
                length += chunk.length;
                if (length > 16384) { req.destroy(); return; }
                chunks.push(chunk);
            }
            const next = normalize(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            const serialized = JSON.stringify({nodeUuid: next.nodeUuid, routes:[...next.routes.values()]});
            const previous = JSON.stringify({nodeUuid, routes:[...routes.values()]});
            if (previous !== serialized) {
                writeFileSync(`${statePath}.tmp`, serialized, { mode: 0o600 });
                renameSync(`${statePath}.tmp`, statePath);
                dropTraffic(); nodeUuid = next.nodeUuid; routes = next.routes;
            }
            reply(200, {ok:true, routes:routes.size});
        } catch { reply(400, {ok:false}); }
    });
    api.requestTimeout = 10000;
    api.headersTimeout = 5000;
    api.on('error', err => { console.error('Control bind failed:', err.code); process.exit(1); });
    api.listen(controlPort, controlAddress);
    return { close() { clearInterval(expire); dropTraffic(); api.close(); for (const listener of resources) listener.close(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const parsePorts = value => value.split(',').map(value => {
        const [protocol, port] = value.split(':'); return { protocol, port: Number(port) };
    });
    const ports = parsePorts(process.env.RELAY_PORTS || '');
    const exitPorts = parsePorts(process.env.RELAY_EXIT_PORTS || process.env.RELAY_PORTS || '');
    startRelayV2({ dir: process.env.RELAY_STATE_DIR || '/state', ports, exitPorts,
        controlPort: Number(process.env.RELAY_CONTROL_PORT || 9443),
        targetAddress: process.env.RELAY_TARGET_ADDRESS,
        bindAddress: process.env.RELAY_BIND_ADDRESS || '0.0.0.0',
        controlAddress: process.env.RELAY_CONTROL_ADDRESS || '0.0.0.0',
        controlAllowedIPv4: process.env.RELAY_CONTROL_ALLOWED_IPV4 });
}
