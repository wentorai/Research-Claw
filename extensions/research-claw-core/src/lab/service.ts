import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { consult, Hub, plain, requireLab, type Input, type Snapshot } from './hub.js';
import { identity, interfaces, pin, privateIP, Transport, type Address, type Identity } from './transport.js';

interface Config extends Address {
  agentAccess?:boolean;
  labId:string;
  keys: Identity; host:boolean; id:string; name:string; enabled:boolean; accept:boolean;
}

export class LabService {
  private db?: Database.Database;
  private config?: Config;
  private network?: Transport;
  private hub?: Hub;
  private snapshot?: Snapshot;
  private interval?: NodeJS.Timeout;
  private pending = false;
  private revision = 0;

  get agentAccess() {
    return this.config?.enabled && this.config.agentAccess && this.snapshot ? this.revision : null;
  }

  async start(stateDir:string) {
    if (this.db) return;
    const folder = join(stateDir,'research-claw-lab');
    mkdirSync(folder,{recursive:true,mode:0o700});
    const db = this.db = new Database(join(folder,'lab.sqlite'));
    db.pragma('secure_delete = ON');
    db.exec('CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY, body TEXT);' +
      'CREATE TABLE IF NOT EXISTS audit (created INTEGER, actor TEXT, action TEXT);' +
      'CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, name TEXT, cert TEXT UNIQUE);' +
      'CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, author TEXT, body TEXT)');
    const saved = db.prepare('SELECT body FROM config').pluck().get() as string|undefined;
    this.config = saved ? JSON.parse(saved) : undefined;
    if (this.config?.enabled) {
      try { await this.open(this.config); }
      catch { this.close(); this.save({...this.config,enabled:false}); }
    }
  }

  private save(config?:Config) {
    requireLab(this.db);
    this.db.prepare('INSERT OR REPLACE INTO config VALUES (1,?)').run(JSON.stringify(config ?? null));
    this.config = config;
  }

  private close() {
    this.revision++;
    clearInterval(this.interval);
    this.network?.close();
    this.network = undefined;
    this.hub = undefined;
    this.snapshot = undefined;
  }

  stop() {
    this.close();
    this.db?.close();
    this.db = undefined;
  }

  private async open(c:Config) {
    requireLab(this.db && !this.network);
    const network = this.network = new Transport();
    if (c.host) {
      this.hub = new Hub(this.db,c.id);
      await network.listen(c.ip,c.keys,this.hub);
      requireLab(this.network === network);
    }
    network.discover(c.local,c.labId,c.host);
    this.save({...c,enabled:true});
    let busy = false;
    const poll = async () => {
      if (busy || network !== this.network) return;
      busy = true;
      try {
        const pollRequest = {action:'poll',accept:this.config?.accept};
        const candidate = !this.snapshot && network.candidate;
        network.candidate = undefined;
        const snapshot = (candidate && candidate !== this.config?.ip
          ? await network.send({...c,ip:candidate},c.keys,pollRequest)
          : await this.call(pollRequest)) as Snapshot;
        if (network !== this.network) return;
        requireLab(Array.isArray(snapshot.members) && Array.isArray(snapshot.jobs));
        if (candidate && this.config && candidate !== this.config.ip) this.save({...this.config,ip:candidate});
        this.snapshot = {members:snapshot.members,jobs:snapshot.jobs};
        if (snapshot.work && this.config?.accept) {
          await this.call({action:'answer',id:snapshot.work.id,refs:consult(snapshot.work)});
        }
      } catch {
        if (network === this.network) this.snapshot = undefined;
      } finally { busy = false; }
    };
    this.interval = setInterval(poll,5000);
    void poll();
  }

  private async call(p:Input) {
    const c = this.config;
    requireLab(c?.enabled && this.network);
    if (this.hub) return this.hub.run(pin(c.keys.cert),p);
    return this.network.send(c,c.keys,p);
  }

  status() {
    const c = this.config;
    return {enabled:!!c?.enabled, host:!!c?.host, id:c?.id, name:c?.name, ip:c?.ip, local:c?.local,
      accept:!!c?.accept, agentAccess:!!c?.agentAccess, addresses:interfaces(), connected:!!this.snapshot,
      members:this.snapshot?.members ?? [],jobs:this.snapshot?.jobs ?? []};
  }

  async manage(p:Input) {
    requireLab(this.db);
    const c = this.config;
    if (p.action === 'off') {
      this.close();
      if (c) this.save({...c,enabled:false});
      return;
    }
    requireLab(!this.pending);
    if (p.action === 'create' || p.action === 'join' || p.action === 'on') {
      this.pending = true;
      const revision = this.revision;
      try {
        if (p.action === 'on') {
          requireLab(c && !c.enabled);
          await this.open({...c,local:p.ip ? String(p.ip) : c.local,ip:c.host && p.ip ? String(p.ip) : c.ip});
          return;
        }
        requireLab(!c);
        const name = plain(p.name,32);
        const local = String(p.ip);
        requireLab(interfaces().includes(local));
        const keys = await identity();
        requireLab(revision === this.revision);
        if (p.action === 'create') {
          const id = randomUUID();
          const ip = String(p.ip);
          requireLab(interfaces().includes(ip));
          this.db.prepare('INSERT INTO members VALUES (?,?,?)').run(id,name,pin(keys.cert));
          try { await this.open({keys,ip,local,id,labId:randomUUID(),name,host:true,ca:keys.cert,enabled:true,accept:false}); }
          catch (error) { this.db?.prepare('DELETE FROM members WHERE id=?').run(id); throw error; }
        } else {
          requireLab(typeof p.code === 'string' && p.code.length < 6000);
          const {ip,ca,token,labId} = JSON.parse(Buffer.from(p.code.trim(),'base64url').toString());
          requireLab(typeof labId === 'string' && /^[a-f0-9-]{36}$/.test(labId));
          requireLab(typeof ip === 'string' && privateIP(ip) && typeof ca === 'string' && typeof token === 'string');
          const network = this.network = new Transport();
          const result = await network.send({ip,ca,local},keys,{action:'join',name,token}) as {id:string};
          requireLab(revision === this.revision && typeof result.id === 'string');
          network.close();
          this.network = undefined;
          await this.open({keys,ip,ca,local,labId,id:result.id,name,host:false,enabled:true,accept:false});
        }
      } catch {
        if (revision === this.revision) this.close();
        throw new Error('LAB_UNAVAILABLE');
      } finally { this.pending = false; }
      return;
    }
    requireLab(c);
    if (p.action === 'leave' && !c.host) {
      if (c.enabled && this.snapshot) await this.call({action:'leave'});
      this.close();
      this.save();
      return;
    }
    requireLab(c.enabled);
    if (p.action === 'agentAccess') {
      this.revision++;
      this.save({...c,agentAccess:p.value === true});
      return;
    }
    if (p.action === 'invite') {
      requireLab(this.hub);
      return {code:Buffer.from(JSON.stringify({ip:c.ip,ca:c.ca,labId:c.labId,token:this.hub.invite()})).toString('base64url')};
    }
    if (p.action === 'accept') {
      this.save({...c,accept:p.value === true});
      return;
    }
    // Send only the fields required by this operation.
    const {action,readers,targets,id} = p;
    const known = (value:unknown) => this.snapshot?.members.some(m=>m.id===value);
    switch (action) {
      case 'publish': {
        const project = p.project ? plain(p.project,48) : '';
        requireLab(Array.isArray(readers) && readers.every(known) && (!project || readers.length));
        return this.call({action,title:plain(p.title,120),text:plain(p.text,3000),project,readers});
      }
      case 'search':
        return this.call({action,query:p.query ? plain(p.query,100) : '',mine:p.mine===true,
          offset:Number.isSafeInteger(p.offset) ? p.offset : 0});
      case 'ask':
        requireLab(Array.isArray(targets) && targets.length <= 3 && targets.every(known));
        return this.call({action,question:plain(p.question,500),targets});
      case 'remove':
      case 'cancel':
      case 'withdraw':
        requireLab(typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id));
        return this.call({action,id});
      default: throw new Error('LAB_DENIED');
    }
  }
}
