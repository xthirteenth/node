import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, copyFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { createSocket } from 'node:dgram';
import { request } from 'node:https';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startRelayV2 } from './relay-v2.mjs';

test('authenticated multiple TCP/UDP routes, reject foreign targets, clear routes', { timeout: 15000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(),'relay-v2-'));
    const token = 'a'.repeat(64), id='11111111-1111-1111-1111-111111111111';
    writeFileSync(join(dir,'token'),token);
    if (process.env.RELAY_TEST_CERT_DIR) { for (const f of ['key.pem','cert.pem']) copyFileSync(join(process.env.RELAY_TEST_CERT_DIR,f),join(dir,f)); } else execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1','-keyout',join(dir,'key.pem'),'-out',join(dir,'cert.pem')],{stdio:'ignore'});
    const echo = createServer(s=>s.pipe(s)); echo.listen(0,'127.0.0.1'); await once(echo,'listening');
    const targetPort = echo.address().port;
    const udp = createSocket('udp4'); udp.on('message',(data,peer)=>udp.send(data,peer.port,peer.address)); udp.bind(0,'127.0.0.1'); await once(udp,'listening');
    const udpPort = udp.address().port;
    async function reservePort() { const s=createServer(); s.listen(0,'127.0.0.1'); await once(s,'listening'); const p=s.address().port; await new Promise(resolve=>s.close(resolve)); return p; }
    const entry1=await reservePort(), entry2=await reservePort(), control=await reservePort();
    const relay = startRelayV2({dir,ports:[{protocol:'TCP',port:entry1},{protocol:'TCP',port:entry2},{protocol:'UDP',port:entry2}],exitPorts:[{protocol:'TCP',port:targetPort},{protocol:'UDP',port:udpPort}],controlPort:control,targetAddress:'127.0.0.1',bindAddress:'127.0.0.1',controlAddress:'127.0.0.1',controlAllowedIPv4:'127.0.0.1'});
    t.after(()=>{relay.close(); echo.close(); udp.close(); rmSync(dir,{recursive:true,force:true});});
    const ca=readFileSync(join(dir,'cert.pem'));
    const put=(routes,secret=token,nodeUuid=id,localAddress='127.0.0.1')=>new Promise((resolve,reject)=>{
        const req=request({hostname:'127.0.0.1',localAddress,port:control,path:'/v2/routes',method:'PUT',ca,headers:{Authorization:`Bearer ${secret}`}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);req.end(JSON.stringify({nodeUuid,routes}));
    });
    const route=(protocol,port,entryPort)=>({address:'127.0.0.1',protocol,port,entryPort});
    const routes=[route('TCP',targetPort,entry1),route('TCP',targetPort,entry2),route('UDP',udpPort,entry2)];
    assert.equal(await put(routes,token,id,'127.0.0.2'),403);
    assert.equal(await put(routes,'incorrect'),401);
    assert.equal(await put([{...routes[0],address:'8.8.8.8'}]),400);
    assert.equal(await put([{...routes[0],port:22}]),400);
    assert.equal(await put([routes[0],routes[0]]),400);
    assert.equal(await put(routes),200);
    assert.equal(await put(routes,token,'22222222-2222-2222-2222-222222222222'),400);
    for (const port of [entry1,entry2]) {
        const c=connect(port,'127.0.0.1'); await once(c,'connect'); c.write('hello'); assert.equal((await once(c,'data'))[0].toString(),'hello'); c.destroy();
    }
    const datagram=createSocket('udp4'); t.after(()=>datagram.close()); datagram.send('udp',entry2,'127.0.0.1'); assert.equal((await once(datagram,'message'))[0].toString(),'udp');
    assert.equal(JSON.parse(readFileSync(join(dir,'routes-v2.json'))).routes.length,3);
    assert.equal(await put([]),200); assert.equal(JSON.parse(readFileSync(join(dir,'routes-v2.json'))).routes.length,0);
});
