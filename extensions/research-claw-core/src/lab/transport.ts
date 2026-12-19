import { createServer, request } from 'node:https';
import { isIPv4, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { TLSSocket } from 'node:tls';
import { randomUUID, X509Certificate } from 'node:crypto';
import mdns from 'multicast-dns';
import { Hub, requireLab, validateReply, type Input } from './hub.js';

export interface Identity { key:string; cert:string }
export interface Address { ip:string; ca:string; local:string }
const port = 45873;
export function privateIP(ip:string) {
  return isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}
export function interfaces() {
  return Object.values(networkInterfaces()).flatMap(entries => entries ?? [])
    .filter(entry => !entry.internal && privateIP(entry.address)).map(entry => entry.address);
}
export function pin(cert:string) {
  return new X509Certificate(cert).raw.toString('base64');
}
export async function identity(): Promise<Identity> {
  const {generate} = await import('selfsigned');
  const {cert,private:key} = await generate([{name:'commonName',value:randomUUID()}],{
    algorithm:'sha256', notAfterDate:new Date(Date.now()+365*86400000*3),
    extensions:[{name:'basicConstraints',cA:false},
      {name:'subjectAltName',altNames:[{type:2,value:'researchclaw.local'}]},
      {name:'extKeyUsage',clientAuth:true,serverAuth:true}],
  });
  return {cert,key};
}

function message(role:'user'|'agent', data:unknown) {
  return {kind:'message', role,messageId:randomUUID(),parts:[{kind:'data',data}]};
}

export class Transport {
  private sockets = new Set<Socket>();
  private server?: ReturnType<typeof createServer>;
  private abort = new AbortController();
  private rates = new Map<string,number>();
  private discovery?: mdns.MulticastDNS;
  private announce?: NodeJS.Timeout;
  candidate?: string;

  discover(local:string, labId:string, host:boolean) {
    requireLab(interfaces().includes(local));
    const dns = this.discovery = mdns({interface:local,bind:'0.0.0.0'});
    // An invitation also carries a direct address for networks that block mDNS.
    dns.on('error',()=>clearInterval(this.announce));
    const name = '_researchclaw._tcp.local';
    const instance = labId+'.'+name;
    const target = labId+'.local';
    if (host) {
      const advertise = () => dns.respond({answers:[
        {name,type:'PTR',ttl:30,data:instance},
        {name:instance,type:'SRV',ttl:30,data:{port,target,priority:0,weight:0}},
        {name:target,type:'A',ttl:30,data:local},
      ]});
      dns.once('ready',advertise);
      this.announce = setInterval(advertise,15000);
    } else {
      dns.on('response',(packet,remote)=>{
        if (privateIP(remote.address) && packet.answers?.some(a=>a.name===target && a.type==='A' && a.data===remote.address)) {
          this.candidate = remote.address;
        }
      });
    }
  }

  close() {
    clearInterval(this.announce);
    this.discovery?.destroy();
    this.abort.abort();
    this.server?.close();
    for (const socket of this.sockets) socket.destroy();
  }

  listen(ip:string, keys:Identity, hub:Hub) {
    requireLab(interfaces().includes(ip));
    // Self-issued client certificates are pinned by the hub at invitation redemption.
    const server = this.server = createServer({...keys,minVersion:'TLSv1.3',requestCert:true,
      rejectUnauthorized:false,handshakeTimeout:5000,requestTimeout:8000}, async (req,res) => {
      try {
        const socket = req.socket as TLSSocket;
        const address = socket.remoteAddress;
        const raw = socket.getPeerCertificate().raw;
        requireLab(raw && raw.length <= 4096 && address && privateIP(address) && !this.abort.signal.aborted);
        const now = Date.now();
        for (const [k,t] of this.rates) if (t <= now) this.rates.delete(k);
        const next = Math.max(now,this.rates.get(address) ?? 0);
        requireLab(next < now+4000);
        this.rates.set(address,next+250);
        if (req.method === 'GET' && req.url === '/.well-known/agent-card.json') {
          requireLab(hub.authenticated(raw.toString('base64')));
          res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});
          res.end(JSON.stringify({
            protocolVersion:'0.3.0',name:'ResearchClaw Lab',version:'1.0.0',
            description:'Member-only search of explicitly published research notes',
            url:'https://'+ip+':'+port+'/a2a',capabilities:{},
            securitySchemes:{device:{type:'mutualTLS'}},security:[{device:[]}],
            defaultInputModes:['application/json'],defaultOutputModes:['application/json'],
            skills:[{id:'search',name:'Lab search',description:'Search authorized sources',tags:['research']}],
          }));
          return;
        }
        requireLab(req.method === 'POST' && req.url === '/a2a');
        const chunks:Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          requireLab(size <= 24576);
          chunks.push(chunk);
        }
        const frame = JSON.parse(Buffer.concat(chunks).toString());
        const msg = frame.params.message;
        requireLab(!this.abort.signal.aborted && frame.jsonrpc === '2.0' && typeof frame.id === 'string' &&
          frame.method === 'message/send' && msg.kind === 'message' && msg.role === 'user' &&
          msg.parts.length === 1 && msg.parts[0].kind === 'data');
        const result = hub.run(raw.toString('base64'),msg.parts[0].data);
        res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});
        res.end(JSON.stringify({jsonrpc:'2.0',id:frame.id,result:message('agent',result)}));
      } catch {
        res.writeHead(403);
        res.end();
      }
    });
    server.maxConnections = 80;
    server.on('connection',stream => {
      const socket = stream as Socket;
      this.sockets.add(socket);
      socket.setTimeout(10000,() => socket.destroy());
      socket.on('close',()=>this.sockets.delete(socket));
    });
    return new Promise<void>((resolve,reject) => {
      server.on('error',reject);
      server.listen({host:ip,port,signal:this.abort.signal},resolve);
    });
  }

  send(peer:Address, keys:Identity, data:Input) {
    const id = randomUUID();
    requireLab(privateIP(peer.ip));
    return new Promise<unknown>((resolve,reject) => {
      const req = request({host:peer.ip,port,path:'/a2a',method:'POST',agent:false,...keys,
        localAddress:peer.local,servername:'researchclaw.local',ca:peer.ca,minVersion:'TLSv1.3',signal:this.abort.signal,
        headers:{'Content-Type':'application/json'}}, async res => {
        try {
          requireLab(res.statusCode === 200);
          let body = '';
          res.setEncoding('utf8');
          for await (const chunk of res) {
            body += chunk;
            requireLab(body.length <= 800000);
          }
          const frame = JSON.parse(body);
          requireLab(frame.id === id && frame.result.role === 'agent' && !this.abort.signal.aborted);
          const result = frame.result.parts[0].data;
          validateReply(data.action,result);
          resolve(result);
        } catch (error) { res.destroy(); reject(error); }
      });
      const timer = setTimeout(()=>req.destroy(new Error('LAB_TIMEOUT')),8000);
      req.on('close',()=>clearTimeout(timer));
      req.on('error',reject);
      req.end(JSON.stringify({jsonrpc:'2.0',id,method:'message/send',params:{message:message('user',data)}}));
    });
  }
}
