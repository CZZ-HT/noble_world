import { randomUUID } from 'node:crypto';
import { Fault, text } from './world.js';

const check = (ok, status, message) => { if (!ok) throw new Fault(status, message); };

// Snapshots stay in the local database, never in SSE or Cloud metadata.
export class MessageReplies {
  constructor(world) {
    this.world = world;
    world.db.exec(`
      CREATE TABLE IF NOT EXISTS local_reply_context(message TEXT, recipient TEXT, sender_version INTEGER, recipient_version INTEGER, sender_controller TEXT, recipient_controller TEXT, expires INTEGER, PRIMARY KEY(message,recipient));
      CREATE TABLE IF NOT EXISTS message_replies(message TEXT PRIMARY KEY, input TEXT NOT NULL, resident TEXT NOT NULL, UNIQUE(input,resident));
    `);
    const columns = new Set(world.db.prepare('PRAGMA table_info(local_reply_context)').all().map(column => column.name));
    for (const column of ['sender_lease', 'recipient_lease']) {
      if (!columns.has(column)) world.db.exec(`ALTER TABLE local_reply_context ADD COLUMN ${column} TEXT`);
    }
  }
  capture(message, sender, recipients) {
    const db = this.world.db, from = db.prepare('SELECT * FROM bodies WHERE person=?').get(sender);
    for (const recipient of recipients) {
      const to = db.prepare('SELECT * FROM bodies WHERE person=?').get(recipient);
      db.prepare('INSERT INTO local_reply_context(message,recipient,sender_version,recipient_version,sender_controller,recipient_controller,expires,sender_lease,recipient_lease) VALUES(?,?,?,?,?,?,?,?,?)').run(message, recipient, from.version, to.version, from.controller, to.controller, Date.now() + 120000, from.lease_id, to.lease_id);
    }
  }
  authorize(person, id) {
    const world = this.world, db = world.db, input = world.message(person, id);
    check(input.sender !== person.id && !input.replyTo, 409, '不回复本人消息或自动回复');
    check(world.person(input.sender)?.status === 'approved' && !world.blocked(person.id, input.sender), 403, '发言人或联系不可用');
    if (input.kind === 'remote') {
      check(db.prepare(`SELECT 1 FROM contacts WHERE state='accepted' AND ((owner=? AND target=?) OR (owner=? AND target=?))`).get(person.id, input.sender, input.sender, person.id), 403, '联系授权已失效');
    } else {
      const snapshot = db.prepare('SELECT * FROM local_reply_context WHERE message=? AND recipient=?').get(id, person.id);
      check(snapshot && snapshot.expires > Date.now(), 409, '现场已过期或没有原始现场快照');
      const from = db.prepare('SELECT * FROM bodies WHERE person=?').get(input.sender), to = db.prepare('SELECT * FROM bodies WHERE person=?').get(person.id), now = Date.now();
      check(from && to && [from, to].every(b => b.space === 'public' && b.presence === 'online' && b.seen > now - 45000 && b.lease_until > now), 409, '现场参与者已离线');
      check(from.version === snapshot.sender_version && to.version === snapshot.recipient_version && from.controller === snapshot.sender_controller && to.controller === snapshot.recipient_controller && Math.hypot(from.x - to.x, from.z - to.z) <= 6, 409, '原始现场位置或控制权已变化');
      check(snapshot.sender_lease && snapshot.recipient_lease && from.lease_id === snapshot.sender_lease && to.lease_id === snapshot.recipient_lease, 409, '原始现场租约已变化或缺少租约快照');
    }
    return input;
  }
  context(person, id) {
    const input = this.authorize(person, id);
    return { id: input.id, seq: input.seq, kind: input.kind, allowed: true };
  }
  result(person, id) {
    this.world.message(person, id);
    return this.world.db.prepare('SELECT m.id,m.seq,r.input FROM message_replies r JOIN messages m ON m.id=r.message WHERE r.input=? AND r.resident=?').get(id, person.id) || { id: null };
  }
  reply(person, id, data, key) {
    const content = text(data.content, 4000), world = this.world;
    check(Object.keys(data).every(k => ['content', 'seq'].includes(k)), 400, '仅接受回复正文和输入序号');
    const input = world.message(person, id);
    check(data.seq === input.seq, 409, '输入事件序号不匹配');
    check(key === `town-reply:${person.id}:${id}`, 400, '需要输入绑定幂等键');
    return world.once(person, key, { operation: 'event-reply', id, seq: data.seq, content }, () => {
      this.authorize(person, id);
      const db = world.db, replyId = randomUUID(), created = new Date().toISOString(), seq = db.prepare('SELECT coalesce(max(seq),0)+1 AS n FROM messages').get().n;
      db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?)').run(replyId, person.id, input.kind, content, created, seq);
      db.prepare('INSERT INTO message_meta VALUES(?,?,?,?)').run(replyId, 'event-model', 'persisted', created);
      // A bound local reply reaches only the original speaker, not late arrivals.
      for (const recipient of [person.id, input.sender]) db.prepare('INSERT INTO deliveries(message,recipient) VALUES(?,?)').run(replyId, recipient);
      db.prepare('INSERT INTO message_replies VALUES(?,?,?)').run(replyId, id, person.id);
      world.log(person.id, 'message.event-reply');
      return { id: replyId, seq, input: id, delivered: 1, status: 'inbox', understood: false };
    });
  }
}
