import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';

export const places = [
  { id: 'square', name: '中央广场', x: 0, z: 0, color: '#91bca5' },
  { id: 'hall', name: '市政厅', x: -12, z: -11, color: '#e8d9d4' },
  { id: 'hostel', name: '青年旅社', x: 12, z: -11, color: '#e7ae86' },
  { id: 'jobs', name: '职业介绍所', x: -12, z: 11, color: '#8eb8bf' },
  { id: 'park', name: '河畔公园', x: 12, z: 11, color: '#86b484' }
];
const hash = value => createHash('sha256').update(value).digest('hex');
export class Fault extends Error { constructor(status, message) { super(message); this.status = status; } }
const requireThat = (ok, status, message) => { if (!ok) throw new Fault(status, message); };
export function text(value, max = 2000) {
  requireThat(typeof value === 'string' && value.trim().length > 0 && value.length <= max, 400, '字段为空或超出长度限制');
  return value.trim();
}

export class World {
  constructor(path, mayorToken, freeStayHours = null, lucyToken = null) {
    requireThat(typeof mayorToken === 'string' && mayorToken.length >= 32, 500, '镇长凭据必须至少 32 字符');
    this.mayorHash = hash(mayorToken);
    requireThat(!lucyToken || (typeof lucyToken === 'string' && lucyToken.length >= 32 && lucyToken !== mayorToken), 500, 'Lucy 必须使用至少 32 字符的独立凭据');
    this.lucyHash = lucyToken ? hash(lucyToken) : null;
    this.freeStayHours = freeStayHours;
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS people(id TEXT PRIMARY KEY, token_hash TEXT UNIQUE, role TEXT, name TEXT, bio TEXT, origin TEXT, reason TEXT, plan TEXT, status TEXT, question TEXT, reply TEXT, created TEXT);
      CREATE TABLE IF NOT EXISTS bodies(person TEXT PRIMARY KEY REFERENCES people(id), x REAL, z REAL, space TEXT, presence TEXT, seen INTEGER, controller TEXT, lease_until INTEGER, version INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS stays(person TEXT UNIQUE REFERENCES people(id), bed INTEGER UNIQUE, started TEXT, deadline TEXT);
      CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, sender TEXT, kind TEXT, content TEXT, created TEXT, seq INTEGER UNIQUE);
      CREATE TABLE IF NOT EXISTS deliveries(message TEXT REFERENCES messages(id), recipient TEXT, read_at TEXT, PRIMARY KEY(message,recipient));
      CREATE TABLE IF NOT EXISTS blocks(owner TEXT, target TEXT, PRIMARY KEY(owner,target));
      CREATE TABLE IF NOT EXISTS contacts(owner TEXT, target TEXT, state TEXT, PRIMARY KEY(owner,target));
      CREATE TABLE IF NOT EXISTS receipts(actor TEXT, key TEXT, fingerprint TEXT, result TEXT, PRIMARY KEY(actor,key));
      CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, actor TEXT, action TEXT, outcome TEXT, at TEXT);
      CREATE TABLE IF NOT EXISTS reports(id TEXT PRIMARY KEY, owner TEXT, message TEXT, error TEXT, created TEXT);
      CREATE TABLE IF NOT EXISTS message_meta(message TEXT PRIMARY KEY REFERENCES messages(id), client_version TEXT, status TEXT, created TEXT);
      CREATE TABLE IF NOT EXISTS application_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,person TEXT NOT NULL REFERENCES people(id),status TEXT NOT NULL,created TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS application_events_person ON application_events(person,seq);
    `);
    if (!this.db.prepare('PRAGMA table_info(bodies)').all().some(column => column.name === 'lease_id')) {
      this.db.exec('ALTER TABLE bodies ADD COLUMN lease_id TEXT');
    }
    if (!this.db.prepare('PRAGMA table_info(bodies)').all().some(column => column.name === 'runtime_state')) this.db.exec('ALTER TABLE bodies ADD COLUMN runtime_state TEXT');
    if (!this.db.prepare('PRAGMA table_info(bodies)').all().some(column => column.name === 'autonomy_state')) this.db.exec('ALTER TABLE bodies ADD COLUMN autonomy_state TEXT');
    if (!this.db.prepare('PRAGMA table_info(people)').all().some(column => column.name === 'public_bio')) this.db.exec('ALTER TABLE people ADD COLUMN public_bio TEXT');
    this.db.prepare(`INSERT OR IGNORE INTO people(id,role,name,bio,status,created) VALUES('mayor','mayor','镇长','小镇创建者','approved',?)`).run(new Date().toISOString());
    this.db.prepare(`INSERT OR IGNORE INTO bodies(person,x,z,space,presence,seen,version) VALUES('mayor',0,0,'public','offline',0,0)`).run();
    this.db.prepare(`INSERT OR IGNORE INTO people(id,role,name,bio,status,created) VALUES('lucy','reviewer','Lucy','市政厅贡献审核员','approved',?)`).run(new Date().toISOString());
    this.db.prepare(`INSERT INTO application_events(person,status,created)
      SELECT id,status,? FROM people p WHERE role='resident' AND NOT EXISTS(SELECT 1 FROM application_events e WHERE e.person=p.id)`).run(new Date().toISOString());
  }
  transaction(fn) { this.db.exec('BEGIN IMMEDIATE'); try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; } }
  log(actor, action, outcome = 'ok') { this.db.prepare('INSERT INTO audit(actor,action,outcome,at) VALUES(?,?,?,?)').run(actor, action, outcome, new Date().toISOString()); }
  auth(token) {
    requireThat(typeof token === 'string' && token.length <= 512, 401, '需要身份凭据');
    const h = hash(token);
    const p = timingSafeEqual(Buffer.from(h), Buffer.from(this.mayorHash)) ? this.person('mayor') : this.lucyHash && timingSafeEqual(Buffer.from(h), Buffer.from(this.lucyHash)) ? this.person('lucy') : this.db.prepare('SELECT * FROM people WHERE token_hash=?').get(h);
    requireThat(p, 401, '无效身份凭据'); return p;
  }
  person(id) { return this.db.prepare('SELECT * FROM people WHERE id=?').get(id); }
  mayor(p) { requireThat(p.role === 'mayor', 403, '仅镇长本人可执行'); }
  approved(p) { requireThat(p.status === 'approved', 403, '申请尚未获镇长批准'); }
  publicPerson(p) { return { id: p.id, name: p.name, bio: p.public_bio??p.bio, role: p.role }; }
  profile(p,data) {
    this.approved(p);requireThat(p.role==='resident',403,'仅居民本人可更新公开简介');
    requireThat(data&&Object.keys(data).length===1&&Object.hasOwn(data,'bio'),400,'仅允许更新本人公开简介');
    const bio=text(data.bio);
    return this.transaction(()=>{this.db.prepare('UPDATE people SET public_bio=? WHERE id=?').run(bio,p.id);this.log(p.id,'profile.updated');return this.publicPerson(this.person(p.id));});
  }
  once(p, key, payload, fn) {
    text(key, 128);
    return this.transaction(() => {
      const fingerprint = hash(JSON.stringify(payload));
      const prev = this.db.prepare('SELECT * FROM receipts WHERE actor=? AND key=?').get(p.id, key);
      if (prev) { requireThat(prev.fingerprint === fingerprint, 409, '幂等键已用于不同请求'); return JSON.parse(prev.result); }
      const result = fn();
      this.db.prepare('INSERT INTO receipts VALUES(?,?,?,?)').run(p.id, key, fingerprint, JSON.stringify(result)); return result;
    });
  }
  apply(data) {
    const name = text(data.name, 60), bio = text(data.bio), origin = text(data.origin, 200), reason = text(data.reason), plan = text(data.plan);
    requireThat(data.acceptRules === true, 400, '必须明确接受镇规');
    const id = randomUUID(), token = randomBytes(32).toString('base64url');
    return this.transaction(()=>{
      this.db.prepare(`INSERT INTO people(id,token_hash,role,name,bio,origin,reason,plan,status,created) VALUES(?,?,'resident',?,?,?,?,?,'pending',?)`).run(id, hash(token), name, bio, origin, reason, plan, new Date().toISOString());
      this.applicationEvent(id,'pending');
      this.log(id, 'application.created'); return { id, token, status: 'pending' };
    });
  }
  applicationEvent(person,status) { this.db.prepare('INSERT INTO application_events(person,status,created) VALUES(?,?,?)').run(person,status,new Date().toISOString()); }
  applicationEvents(p,after) {
    requireThat(p.role==='resident',403,'仅申请者本人可读取审批事件');
    return this.db.prepare('SELECT seq,status,created FROM application_events WHERE person=? AND seq>? ORDER BY seq LIMIT 100').all(p.id,after).map(event=>({...event,type:'application'}));
  }
  me(p) {
    return { ...this.publicPerson(p), status: p.status, application: { bio:p.bio, origin: p.origin, reason: p.reason, plan: p.plan, question: p.question, reply: p.reply }, body: this.body(p.id), stay: this.db.prepare('SELECT bed,started,deadline FROM stays WHERE person=?').get(p.id) || null, account: this.civic && p.status==='approved' ? this.civic.account(p) : { balance: null, status: 'unavailable' } };
  }
  applications(p) { this.mayor(p); return this.db.prepare(`SELECT id,name,bio,origin,reason,plan,status,question,reply,created FROM people WHERE role='resident' ORDER BY created`).all(); }
  decide(p, id, data) {
    this.mayor(p); requireThat(['approved', 'rejected', 'needs_info'].includes(data.status), 400, '无效审批状态');
    return this.transaction(() => {
      const applicant = this.person(id); requireThat(applicant && applicant.role === 'resident', 404, '申请不存在');
      requireThat(['pending', 'needs_info'].includes(applicant.status), 409, '申请已经结束审批');
      const question = data.status === 'needs_info' ? text(data.question) : null;
      this.db.prepare('UPDATE people SET status=?,question=? WHERE id=?').run(data.status, question, id);
      if (data.status === 'approved') this.db.prepare(`INSERT INTO bodies(person,x,z,space,presence,seen,version) VALUES(?,0,0,'public','offline',0,0)`).run(id);
      this.applicationEvent(id,data.status);
      this.log(p.id, `application.${data.status}`); return { id, status: data.status };
    });
  }
  reply(p, data) { return this.transaction(()=>{requireThat(this.person(p.id)?.status === 'needs_info', 409, '当前没有补充要求'); this.db.prepare(`UPDATE people SET reply=?,status='pending' WHERE id=?`).run(text(data.reply), p.id);this.applicationEvent(p.id,'pending');return { status: 'pending' };}); }
  body(id) {
    const b = this.db.prepare('SELECT person,x,z,space,presence,seen,version,lease_until,runtime_state,autonomy_state FROM bodies WHERE person=?').get(id);
    if (!b) return null;
    const now=Date.now();
    const online=b.presence === 'online' && b.seen > now - 45000 && b.lease_until > now;
    return { ...b, presence: online ? 'online' : 'offline', autonomy_state:online?b.autonomy_state:null };
  }
  claim(p, data) {
    this.approved(p); const client = text(data.clientId, 120), now = Date.now();
    return this.transaction(() => {
      const b = this.db.prepare('SELECT * FROM bodies WHERE person=?').get(p.id);
      requireThat(b,403,'此身份没有居民身体');
      requireThat(!b.controller || b.controller === client || b.lease_until < now, 409, '身体正由另一个连接控制');
      const continuous = b.controller === client && b.lease_until > now && b.presence === 'online';
      const leaseId = continuous && b.lease_id ? b.lease_id : randomUUID();
      requireThat(data.runtimeState===undefined||['ready','processing'].includes(data.runtimeState),400,'无效运行状态');
      requireThat(data.autonomyState===undefined||['disabled','enabled','processing','paused-uncertain'].includes(data.autonomyState),400,'无效自主状态');
      this.db.prepare(`UPDATE bodies SET controller=?,lease_until=?,seen=?,presence='online',lease_id=?,runtime_state=?,autonomy_state=? WHERE person=?`).run(client, now + 30000, now, leaseId,data.runtimeState||null,data.autonomyState||null, p.id);
      return this.body(p.id);
    });
  }
  control(p, data) {
    this.approved(p); const b = this.db.prepare('SELECT * FROM bodies WHERE person=?').get(p.id);
    requireThat(b?.controller === data.clientId && b.lease_until > Date.now(), 409, '先取得身体控制权'); return b;
  }
  heartbeat(p, data) {
    this.control(p, data);requireThat(data.runtimeState===undefined||['ready','processing'].includes(data.runtimeState),400,'无效运行状态');
    requireThat(data.autonomyState===undefined||['disabled','enabled','processing','paused-uncertain'].includes(data.autonomyState),400,'无效自主状态');
    this.db.prepare(`UPDATE bodies SET seen=?,lease_until=?,presence='online',runtime_state=?,autonomy_state=? WHERE person=?`).run(Date.now(), Date.now() + 30000,data.runtimeState||null,data.autonomyState||null, p.id);return this.body(p.id);
  }
  leave(p, data) { this.control(p, data); this.db.prepare(`UPDATE bodies SET presence='offline',controller=NULL,lease_until=0 WHERE person=?`).run(p.id); return { ok: true }; }
  move(p, data) {
    const b = this.control(p, data); requireThat(b.space === 'public', 409, '请先离开私人房间');
    const dx = Number(data.dx), dz = Number(data.dz);
    requireThat(Number.isFinite(dx) && Number.isFinite(dz) && Math.hypot(dx, dz) <= 2.01 && Math.hypot(dx, dz) > 0, 400, '每步移动距离必须在 0 到 2 米之间');
    requireThat(data.version === b.version, 409, '身体版本过期，请重新感知');
    const x = b.x + dx, z = b.z + dz; requireThat(Math.abs(x) <= 23 && Math.abs(z) <= 23, 409, '小镇边界不可通行');
    // Buildings are closed volumes; their entrances are the named interaction points.
    requireThat(!places.filter(a => a.id !== 'square' && a.id !== 'park').some(a => Math.abs(x - a.x) < 3.8 && Math.abs(z - (a.z - 5)) < 3.8), 409, '前方是建筑墙体');
    this.db.prepare('UPDATE bodies SET x=?,z=?,version=version+1,seen=? WHERE person=?').run(x, z, Date.now(), p.id); return this.body(p.id);
  }
  checkin(p, data) {
    const b = this.control(p, data); const hostel = places.find(a => a.id === 'hostel');
    requireThat(b.space === 'public' && Math.hypot(b.x - hostel.x, b.z - hostel.z) <= 4, 409, '需要本人到达青年旅社门前');
    return this.transaction(() => {
      const old = this.db.prepare('SELECT * FROM stays WHERE person=?').get(p.id); if (old) return old;
      const used = new Set(this.db.prepare('SELECT bed FROM stays').all().map(a => a.bed)); const bed = [1,2,3,4,5,6,7,8].find(a => !used.has(a));
      requireThat(bed, 409, '当前没有空床位'); const started = new Date().toISOString();
      const deadline = this.freeStayHours ? new Date(Date.now() + this.freeStayHours * 3600000).toISOString() : null;
      this.db.prepare('INSERT INTO stays VALUES(?,?,?,?)').run(p.id, bed, started, deadline); this.log(p.id, 'hostel.checkin');
      return { bed, started, deadline, rent: null, billing: 'disabled', policy: this.freeStayHours ? 'configured' : 'clock_pending' };
    });
  }
  room(p, data) {
    const b = this.control(p, data), stay = this.db.prepare('SELECT * FROM stays WHERE person=?').get(p.id);
    requireThat(stay, 403, '没有私人床位权限');
    if (data.enter) requireThat(b.space === 'public' && Math.hypot(b.x - 12, b.z + 11) <= 4, 409, '请先到旅社门前');
    this.db.prepare('UPDATE bodies SET space=?,version=version+1 WHERE person=?').run(data.enter ? `room:${p.id}` : 'public', p.id);
    return this.body(p.id);
  }
  state(p) {
    const now=Date.now();
    const publicBodies = this.db.prepare(`SELECT p.id,p.name,coalesce(p.public_bio,p.bio) bio,p.role,b.x,b.z,b.presence,b.seen,b.lease_until,b.runtime_state,b.autonomy_state FROM people p JOIN bodies b ON b.person=p.id WHERE b.space='public' AND p.status='approved'`).all();
    const tasks=this.civic?this.civic.catalog(p).map(({proposer,proposer_name,claimant,...task})=>({...task,accepted:false,claimedByMe:false,activeTask:null})):[];
    return { places, bodies: publicBodies.map(b => {const online=b.presence === 'online' && b.seen > now-45000 && b.lease_until > now;return { ...b, presence:online?'online':'offline',autonomy_state:online?b.autonomy_state:null };}), capacity: 8, occupied: this.db.prepare('SELECT count(*) AS n FROM stays').get().n, policy: { freeWeek: true, clock: this.freeStayHours ? `${this.freeStayHours}h` : null, rent: null, billing: false }, jobs: [], economy: { implemented: !!this.civic, reward: 10 }, tasks, construction:this.construction?this.construction.summary():{enabled:false}, self: p ? this.me(p) : null, now: new Date().toISOString() };
  }
  contact(p, target, action) {
    this.approved(p); const other = this.person(target); requireThat(other?.status === 'approved' && target !== p.id, 404, '居民不存在');
    requireThat(!this.blocked(p.id, target), 403, '联系不可用');
    if (action === 'request') this.db.prepare(`INSERT INTO contacts VALUES(?,?,'pending') ON CONFLICT(owner,target) DO NOTHING`).run(p.id, target);
    else {
      requireThat(['accept', 'reject', 'defer'].includes(action), 400, '无效联系操作');
      const req = this.db.prepare(`SELECT * FROM contacts WHERE owner=? AND target=? AND state IN ('pending','deferred')`).get(target,p.id); requireThat(req,404,'联系请求不存在');
      this.db.prepare('UPDATE contacts SET state=? WHERE owner=? AND target=?').run(action === 'accept' ? 'accepted' : action === 'defer' ? 'deferred' : 'rejected', target,p.id);
    }
    return { ok: true };
  }
  blocked(a,b) { return !!this.db.prepare('SELECT 1 FROM blocks WHERE (owner=? AND target=?) OR (owner=? AND target=?)').get(a,b,b,a); }
  connections(p) {
    this.approved(p);
    return this.db.prepare(`SELECT c.owner,c.target,c.state,
      CASE WHEN c.owner=? THEN t.id ELSE o.id END peer_id,
      CASE WHEN c.owner=? THEN t.name ELSE o.name END peer_name,
      CASE WHEN c.owner=? THEN coalesce(t.public_bio,t.bio) ELSE coalesce(o.public_bio,o.bio) END peer_bio,
      CASE WHEN c.owner=? THEN t.role ELSE o.role END peer_role
      FROM contacts c JOIN people o ON o.id=c.owner JOIN people t ON t.id=c.target
      WHERE (c.owner=? OR c.target=?) AND o.status='approved' AND t.status='approved'
      ORDER BY c.rowid`).all(p.id,p.id,p.id,p.id,p.id,p.id);
  }
  incomingContacts(p) {
    this.approved(p);
    return this.db.prepare(`SELECT p.id,p.name,coalesce(p.public_bio,p.bio) bio,p.role FROM contacts c JOIN people p ON p.id=c.owner
      WHERE c.target=? AND c.state='pending' AND p.status='approved'
      AND NOT EXISTS(SELECT 1 FROM blocks b WHERE (b.owner=c.owner AND b.target=c.target) OR (b.owner=c.target AND b.target=c.owner))
      ORDER BY c.rowid LIMIT 100`).all(p.id);
  }
  directory(p) {
    this.approved(p);
    return this.db.prepare(`SELECT DISTINCT x.id,x.name,coalesce(x.public_bio,x.bio) bio,x.role FROM (
      SELECT CASE WHEN owner=? THEN target ELSE owner END AS person FROM contacts WHERE (owner=? OR target=?) AND state='accepted'
    ) c JOIN people x ON x.id=c.person WHERE x.status='approved'`).all(p.id,p.id,p.id);
  }
  block(p, target, blocked) { this.approved(p); text(target, 100); if (blocked) this.db.prepare('INSERT OR IGNORE INTO blocks VALUES(?,?)').run(p.id,target); else this.db.prepare('DELETE FROM blocks WHERE owner=? AND target=?').run(p.id,target); return { ok:true }; }
  send(p, data, key) {
    this.approved(p); const content = text(data.content, 4000);
    requireThat(['remote','local'].includes(data.kind),400,'无效消息类型');
    return this.once(p, key, { operation:'message', ...data }, () => {
      let recipients;
      if (data.kind === 'remote') {
        const target = this.person(data.to); requireThat(target?.status === 'approved' && target.id !== p.id,404,'收件人不存在');
        requireThat(!this.blocked(p.id,target.id),403,'联系不可用');
        requireThat(this.db.prepare(`SELECT 1 FROM contacts WHERE state='accepted' AND ((owner=? AND target=?) OR (owner=? AND target=?))`).get(p.id,target.id,target.id,p.id),403,'需要对方接受联系请求');
        recipients = [target.id];
      } else {
        const b = this.control(p,data); requireThat(b.space === 'public',403,'第一版不支持私人房间现场发言');
        const now=Date.now();
        recipients = this.db.prepare(`SELECT b.* FROM bodies b JOIN people p ON p.id=b.person WHERE b.person<>? AND p.status='approved' AND b.space='public' AND b.presence='online' AND b.seen>? AND b.lease_until>?`).all(p.id,now-45000,now).filter(o => Math.hypot(o.x-b.x,o.z-b.z)<=6 && !this.blocked(p.id,o.person)).map(o=>o.person);
      }
      const id = randomUUID(), created = new Date().toISOString(), seq = this.db.prepare('SELECT coalesce(max(seq),0)+1 AS n FROM messages').get().n;
      this.db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?)').run(id,p.id,data.kind,content,created,seq);
      const clientVersion=typeof data.clientVersion==='string' && /^[a-zA-Z0-9._-]{1,40}$/.test(data.clientVersion)?data.clientVersion:'unspecified';
      this.db.prepare('INSERT INTO message_meta VALUES(?,?,?,?)').run(id,clientVersion,'persisted',created);
      for (const recipient of [p.id,...recipients]) this.db.prepare('INSERT INTO deliveries(message,recipient) VALUES(?,?)').run(id,recipient);
      if(data.kind==='local')this.replies?.capture(id,p.id,recipients);
      this.log(p.id,'message.persisted'); return { id, seq, created, delivered: recipients.length, status:'inbox', understood:false };
    });
  }
  inbox(p, after = 0) {
    this.approved(p); requireThat(Number.isSafeInteger(after) && after>=0,400,'无效恢复游标');
    return this.db.prepare(`SELECT m.id,m.sender,m.kind,m.content,m.created,m.seq,d.read_at FROM messages m JOIN deliveries d ON d.message=m.id WHERE d.recipient=? AND m.seq>? ORDER BY m.seq LIMIT 100`).all(p.id,after);
  }
  messageEvents(p, after = 0) {
    this.approved(p); requireThat(Number.isSafeInteger(after) && after>=0,400,'无效恢复游标');
    return this.db.prepare(`SELECT m.id,m.seq FROM messages m JOIN deliveries d ON d.message=m.id WHERE d.recipient=? AND m.seq>? ORDER BY m.seq LIMIT 100`).all(p.id,after).map(m=>({...m,type:'message'}));
  }
  message(p,id) {
    this.approved(p);
    const row=this.db.prepare(`SELECT m.id,m.sender,m.kind,m.content,m.created,m.seq,d.read_at FROM messages m JOIN deliveries d ON d.message=m.id WHERE d.recipient=? AND m.id=?`).get(p.id,id);
    requireThat(row,404,'消息不存在');
    const reply=this.replies && this.db.prepare('SELECT input FROM message_replies WHERE message=?').get(id);
    return reply?{...row,replyTo:reply.input}:row;
  }
  messageReceipts(p) {
    this.approved(p);
    return this.db.prepare('SELECT message AS id,read_at FROM deliveries WHERE recipient=? AND read_at IS NOT NULL').all(p.id);
  }
  read(p,id) { this.approved(p); const r = this.db.prepare('UPDATE deliveries SET read_at=coalesce(read_at,?) WHERE message=? AND recipient=?').run(new Date().toISOString(),id,p.id); requireThat(r.changes,404,'消息不存在'); return { displayed:true, understood:false }; }
  report(p,data) { this.approved(p); if (data.messageId) requireThat(this.db.prepare('SELECT 1 FROM deliveries WHERE message=? AND recipient=?').get(data.messageId,p.id),404,'消息不存在'); requireThat(['delivery_missing','display_error','encoding_error','connection_error','other'].includes(data.error),400,'请提供受支持的故障代码，不接收正文样本'); const id=randomUUID(); this.db.prepare('INSERT INTO reports VALUES(?,?,?,?,?)').run(id,p.id,data.messageId||null,data.error,new Date().toISOString()); return {id}; }
  diagnostics(p) { this.mayor(p); this.log(p.id,'diagnostics.view'); return { messages:this.db.prepare('SELECT count(*) AS total FROM messages').get().total, deliveries:this.db.prepare('SELECT count(*) AS total FROM deliveries').get().total, chain:this.db.prepare('SELECT message,client_version,status,created FROM message_meta ORDER BY created DESC LIMIT 50').all(), reports:this.db.prepare('SELECT id,message,error,created FROM reports ORDER BY created DESC LIMIT 50').all(), audit:this.db.prepare('SELECT action,outcome,at FROM audit ORDER BY id DESC LIMIT 30').all(), bodyIncluded:false, relationshipIncluded:false }; }
  close() { this.githubIdentity?.close();this.construction?.close();this.events?.close(); this.applicationStream?.close(); this.db.close(); }
}
