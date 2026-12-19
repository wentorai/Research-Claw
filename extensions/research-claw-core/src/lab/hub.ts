import { randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

export type Input = Record<string, unknown>;
export function requireLab(ok: unknown): asserts ok {
  if (!ok) throw new Error('LAB_DENIED');
}

export function plain(value: unknown, max = 80) {
  requireLab(typeof value === 'string' && value.trim() && value.length <= max);
  const s = value.trim().normalize('NFKC');
  const secret = /-----BEGIN|(?:sk-|ghp_|AKIA|Bearer\s+)[\w.-]{8,}|(?:password|token|api[_ -]?key|密码|密钥)\s*[:=]/iu;
  const personal = /\b[a-z]:[\\/]|\/(?:home|Users|root)\/|[\w.+-]+@[\w.-]+\.\w+/iu;
  const instruction = /(?:ignore|disregard).{0,30}instructions|忽略.{0,12}(?:指令|规则|提示词)/iu;
  requireLab(s.length <= max && !/[\p{Cf}\x00-\x08\x0b-\x1f]/u.test(s) &&
    !secret.test(s) && !personal.test(s) && !instruction.test(s));
  return s;
}

interface Member { id: string; name: string; cert: string }
export interface Note {
  id: string; author: string; title: string; text: string; project: string;
  readers: string[]; created: number;
}
export interface Job {
  id: string; owner: string; target: string; question: string;
  created: number; refs?: string[];
}
export interface Work { id: string; question: string; notes: Note[] }
export interface Snapshot {
  members: {id: string; name: string; online: boolean; accept: boolean}[];
  jobs: (Job & {state: string; sources: Note[]})[];
  work?: Work;
}

function checkNotes(notes: Note[], limit:number) {
  requireLab(Array.isArray(notes) && notes.length <= limit);
  for (const n of notes) {
    requireLab(typeof n.id === 'string' && typeof n.author === 'string' && typeof n.project === 'string' &&
      Number.isSafeInteger(n.created) && Array.isArray(n.readers) && n.readers.length <= 64 &&
      n.readers.every(id=>typeof id === 'string'));
    plain(n.title,120);
    plain(n.text,3000);
    if (n.project) plain(n.project,48);
  }
}

// A host is an authenticated peer, not a trusted source of UI data.
export function validateReply(action:unknown, result:unknown) {
  const data = result as Snapshot & {notes:Note[];count:number};
  if (action === 'search') {
    requireLab(Number.isSafeInteger(data.count) && data.count >= 0 && data.count <= 2000);
    checkNotes(data.notes,12);
  }
  if (action !== 'poll') return;
  requireLab(Array.isArray(data.members) && data.members.length <= 64 && Array.isArray(data.jobs) && data.jobs.length <= 9);
  for (const m of data.members) {
    requireLab(typeof m.id === 'string' && typeof m.online === 'boolean' && typeof m.accept === 'boolean');
    plain(m.name,32);
  }
  for (const j of data.jobs) {
    requireLab(typeof j.id === 'string' && typeof j.target === 'string' && ['pending','done','expired'].includes(j.state));
    plain(j.question,500);
    checkNotes(j.sources,3);
  }
  if (data.work) {
    requireLab(typeof data.work.id === 'string');
    plain(data.work.question,500);
    checkNotes(data.work.notes,30);
  }
}

// Workers have no gateway, model, file or network handles. Only return source IDs.
export function consult({question, notes}: Work) {
  const terms = new Set(question.toLowerCase().match(/[a-z0-9]{2,}/g) ?? []);
  for (const match of question.matchAll(/(?=(\p{Script=Han}{2}))/gu)) terms.add(match[1]);
  return notes.map(n => {
    const body = (n.title + ' ' + n.text).toLowerCase();
    const score = [...terms].filter(t => body.includes(t)).length;
    return {id:n.id, score};
  }).filter(n => n.score).sort((a,b) => b.score - a.score).slice(0,3).map(n => n.id);
}

export class Hub {
  private members: Member[];
  private live = new Map<string, {seen:number; accept:boolean}>();
  private jobs: Job[] = [];
  private invitation?: {token:string; until:number};

  constructor(private db: Database.Database, private host: string) {
    this.members = db.prepare('SELECT * FROM members').all() as Member[];
  }

  invite() {
    this.invitation = {token: randomBytes(32).toString('base64url'), until: Date.now()+600_000};
    return this.invitation.token;
  }

  private visible(id: string, author:string|null = null, limit = 2000) {
    return (this.db.prepare(`SELECT body FROM notes WHERE (? IS NULL OR author=?)
      AND (author=? OR json_array_length(body,'$.readers')=0
        OR EXISTS (SELECT 1 FROM json_each(body,'$.readers') WHERE value=?))
      ORDER BY rowid DESC LIMIT ?`).all(author,author,id,id,limit) as {body:string}[])
      .map(row => JSON.parse(row.body) as Note);
  }

  authenticated(cert:string) {
    return this.members.some(m=>m.cert===cert);
  }

  private remove(id: string) {
    requireLab(id !== this.host);
    this.members = this.members.filter(m => m.id !== id);
    this.db.prepare('DELETE FROM members WHERE id=?').run(id);
    this.live.delete(id);
    this.jobs = this.jobs.filter(j => j.owner !== id && j.target !== id);
  }

  run(cert: string, p: Input) {
    const result = this.execute(cert,p);
    if (p.action !== 'poll') {
      const actor = this.members.find(m=>m.cert===cert)?.id ?? 'departed';
      this.db.prepare('INSERT INTO audit VALUES (?,?,?)').run(Date.now(),actor,p.action);
      this.db.prepare('DELETE FROM audit WHERE rowid <= (SELECT max(rowid) FROM audit)-1000').run();
    }
    return result;
  }

  private execute(cert:string,p:Input) {
    const now = Date.now();
    const member = this.members.find(m => m.cert === cert);
    if (p.action === 'join') {
      requireLab(!member && this.invitation && this.invitation.until > now &&
        p.token === this.invitation.token && this.members.length < 64);
      const name = plain(p.name,32);
      requireLab(!this.members.some(m => m.name === name));
      const id = randomUUID();
      this.db.prepare('INSERT INTO members VALUES (?,?,?)').run(id,name,cert);
      this.members.push({id,name,cert});
      this.invitation = undefined;
      return {id};
    }
    requireLab(member);
    const me = member.id;
    const online = (id:string) => (this.live.get(id)?.seen ?? 0) > now-18_000;
    const allowed = (id:unknown): id is string => this.members.some(m => m.id === id);
    this.jobs = this.jobs.filter(j => j.created > now-300_000);
    switch (p.action) {
      case 'leave': this.remove(me); break;
      case 'remove':
        requireLab(me === this.host && allowed(p.id));
        this.remove(p.id);
        break;
      case 'publish': {
        const readers = p.readers;
        requireLab(Array.isArray(readers) && readers.length <= 64 && readers.every(allowed));
        const note: Note = {id:randomUUID(), author:me, title:plain(p.title,120), text:plain(p.text,3000),
          project:p.project ? plain(p.project,48) : '', readers, created:now};
        requireLab(!note.project || readers.length);
        requireLab((this.db.prepare('SELECT count(*) FROM notes').pluck().get() as number) < 2000);
        this.db.prepare('INSERT INTO notes VALUES (?,?,?)').run(note.id,me,JSON.stringify(note));
        break;
      }
      case 'withdraw':
        requireLab(typeof p.id === 'string');
        this.db.prepare('DELETE FROM notes WHERE id=? AND (author=? OR ?=?)').run(p.id,me,me,this.host);
        break;
      case 'search': {
        const q = p.query ? plain(p.query,100).toLowerCase() : '';
        const matches = this.visible(me).filter(n => (!p.mine || n.author === me) &&
          [n.title,n.text,n.project].some(v => v.toLowerCase().includes(q)));
        const offset = Number.isSafeInteger(p.offset) && Number(p.offset)>0 ? Number(p.offset) : 0;
        return {notes:matches.slice(offset,offset+12), count:matches.length};
      }
      case 'ask': {
        const targets = p.targets;
        const question = plain(p.question,500);
        requireLab(Array.isArray(targets) && targets.length && targets.length <= 3 &&
          new Set(targets).size === targets.length && targets.every(t => allowed(t) && t !== me && online(t) && this.live.get(t)?.accept));
        requireLab(this.jobs.filter(j => j.owner === me).length + targets.length <= 9);
        const jobs = targets.map(target => ({id:randomUUID(), owner:me,target,question,created:now}));
        this.jobs.push(...jobs);
        return {ids:jobs.map(j=>j.id)};
      }
      case 'cancel':
        this.jobs = this.jobs.filter(j => j.id !== p.id || j.owner !== me);
        break;
      case 'answer': {
        const job = this.jobs.find(j => j.id === p.id && j.target === me);
        requireLab(job && !job.refs && job.created > now-60_000 && Array.isArray(p.refs) && p.refs.length <= 3);
        const notes = this.visible(job.owner);
        requireLab(p.refs.every(id => notes.some(n => n.author === me && n.id === id)));
        job.refs = p.refs;
        break;
      }
      case 'poll': {
        this.live.set(me,{seen:now,accept:p.accept === true});
        const members = this.members.map(({id,name}) => ({id,name,online:online(id),accept:online(id) && !!this.live.get(id)?.accept}));
        const pending = p.accept === true && this.jobs.find(j => j.target === me && !j.refs && j.created > now-60_000);
        const work = pending ? {id:pending.id, question:pending.question,
          notes:this.visible(pending.owner,me,30)} : undefined;
        const mine = this.jobs.filter(j => j.owner === me);
        const notes = mine.length ? this.visible(me) : [];
        const jobs = mine.map(j => ({...j, state:j.refs ? 'done' : j.created <= now-60_000 ? 'expired' : 'pending',
          sources:notes.filter(n => j.refs?.includes(n.id))}));
        return {members,jobs,work};
      }
      default: throw new Error('LAB_DENIED');
    }
    return {};
  }
}
