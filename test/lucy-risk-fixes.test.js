import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server/app.js';
import { DatabaseSync } from 'node:sqlite';

const mayorToken = 'isolated-lease-risk-credential-at-least-32';
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'town-lease-risk-'));
  const { world } = createApp({ dbPath: join(dir, 'town.sqlite'), mayorToken });
  t.after(() => { world.close(); rmSync(dir, { recursive: true, force: true }); });
  const resident = () => {
    const application = world.apply({ name: '隔离租约居民', bio: '隔离', origin: '隔离', reason: '测试', plan: '测试', acceptRules: true });
    world.decide(world.person('mayor'), application.id, { status: 'approved' });
    return world.auth(application.token);
  };
  const sender = resident(), receiver = resident();
  for (const person of [sender, receiver]) world.claim(person, { clientId: 'same-controller' });
  const input = world.send(sender, { kind: 'local', clientId: 'same-controller', content: 'isolated-lease-message' }, 'isolated-input');
  return { world, sender, receiver, input, dir };
}

for (const participant of ['sender', 'receiver']) {
  for (const renewal of ['leave', 'expiry']) {
    test(`local snapshot cannot cross ${participant} ${renewal} and same-controller reclaim`, t => {
      const f = fixture(t), person = f[participant];
      assert.equal(f.world.replies.context(f.receiver, f.input.id).allowed, true);
      if (renewal === 'leave') f.world.leave(person, { clientId: 'same-controller' });
      else f.world.db.prepare('UPDATE bodies SET lease_until=0 WHERE person=?').run(person.id);
      f.world.claim(person, { clientId: 'same-controller' });
      assert.throws(() => f.world.replies.reply(f.receiver, f.input.id, { seq: f.input.seq, content: 'must-not-send' }, `town-reply:${f.receiver.id}:${f.input.id}`), error => error.status === 409);
      assert.equal(f.world.db.prepare('SELECT count(*) AS n FROM message_replies').get().n, 0);
    });
  }
}

test('continuous claim and heartbeat preserve current snapshot and lease binding', t => {
  const f = fixture(t);
  const before = f.world.db.prepare('SELECT person,lease_id FROM bodies ORDER BY person').all();
  for (const person of [f.sender, f.receiver]) {
    f.world.heartbeat(person, { clientId: 'same-controller' });
    f.world.claim(person, { clientId: 'same-controller' });
  }
  assert.deepEqual(f.world.db.prepare('SELECT person,lease_id FROM bodies ORDER BY person').all(), before);
  const result = f.world.replies.reply(f.receiver, f.input.id, { seq: f.input.seq, content: 'isolated-current-lease-reply' }, `town-reply:${f.receiver.id}:${f.input.id}`);
  assert.equal(result.delivered, 1);
});

test('expired body lease is offline in public state and cannot receive a local message', t => {
  const f=fixture(t);
  f.world.db.prepare('UPDATE bodies SET lease_until=? WHERE person=?').run(Date.now()-1,f.receiver.id);
  assert.equal(f.world.body(f.receiver.id).presence,'offline');
  assert.equal(f.world.state(null).bodies.find(body=>body.id===f.receiver.id).presence,'offline');
  const input=f.world.send(f.sender,{kind:'local',clientId:'same-controller',content:'isolated-expired-local'},'expired-local');
  assert.equal(f.world.db.prepare('SELECT count(*) AS n FROM deliveries WHERE message=? AND recipient=?').get(input.id,f.receiver.id).n,0);
});

test('revoked receiver is not included in live local delivery despite unexpired body lease',t=>{
  const f=fixture(t);f.world.db.prepare("UPDATE people SET status='rejected' WHERE id=?").run(f.receiver.id);
  const input=f.world.send(f.sender,{kind:'local',clientId:'same-controller',content:'isolated-revoked-local'},'revoked-local');
  assert.equal(f.world.db.prepare('SELECT count(*) AS n FROM deliveries WHERE message=? AND recipient=?').get(input.id,f.receiver.id).n,0);
});

test('legacy database adds nullable lease columns, preserves rows, and rejects unbound old contexts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'town-legacy-lease-')), dbPath = join(dir, 'town.sqlite');
  const first = createApp({ dbPath, mayorToken });
  const w = first.world;
  const residents = Array.from({ length: 2 }, () => {
    const a = w.apply({ name: '隔离旧库居民', bio: '隔离', origin: '隔离', reason: '测试', plan: '测试', acceptRules: true });
    w.decide(w.person('mayor'), a.id, { status: 'approved' });
    w.claim(w.auth(a.token), { clientId: 'legacy-controller' });
    return a;
  });
  const input = w.send(w.auth(residents[0].token), { kind: 'local', clientId: 'legacy-controller', content: 'isolated-legacy-message' }, 'legacy-input');
  w.close();
  const old = new DatabaseSync(dbPath);
  old.exec('ALTER TABLE bodies DROP COLUMN lease_id; ALTER TABLE bodies DROP COLUMN autonomy_state; ALTER TABLE local_reply_context DROP COLUMN sender_lease; ALTER TABLE local_reply_context DROP COLUMN recipient_lease;');
  old.close();
  const { world } = createApp({ dbPath, mayorToken });
  t.after(() => { world.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(world.db.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
  assert.equal(world.db.prepare('SELECT count(*) AS n FROM local_reply_context').get().n, 1);
  assert.deepEqual(world.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(world.body(residents[0].id).autonomy_state,null);
  for (const a of residents) world.claim(world.auth(a.token), { clientId: 'legacy-controller' });
  assert.throws(() => world.replies.context(world.auth(residents[1].token), input.id), /缺少租约快照/);
  const next = world.send(world.auth(residents[0].token), { kind: 'local', clientId: 'legacy-controller', content: 'isolated-new-message' }, 'new-input');
  assert.equal(world.replies.context(world.auth(residents[1].token), next.id).allowed, true);
});

test('settings rejects equal-character-length non-ASCII CSRF without exit and still accepts a valid request', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'town-csrf-risk-'));
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    'import {createSettingsServer} from "./scripts/lucy-bridge-settings.js"; const server=createSettingsServer({file:process.argv[1],lifetimeMs:5000}); server.listen(0,"127.0.0.1",()=>console.log(server.address().port));', join(dir, 'config.json')
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', stderr = '';
  child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); await exit; rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 100 && !/^\d+\n/.test(output); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(output, /^\d+\n/);
  const base = `http://127.0.0.1:${Number(output.trim())}`, page = await (await fetch(base)).text();
  const token = page.match(/X-Settings-CSRF':'([a-f0-9]+)'/)[1];
  const invalid = String.fromCharCode(233).repeat(token.length);
  assert.equal(invalid.length, token.length); assert.notEqual(Buffer.byteLength(invalid), Buffer.byteLength(token));
  const request = csrf => new Promise(resolve => {
    const req = http.request(`${base}/save`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', 'X-Settings-CSRF': csrf } }, res => {
      res.resume(); res.once('end', () => resolve({ status: res.statusCode }));
    });
    req.once('error', error => resolve({ error: error.code }));
    req.end(JSON.stringify({ automationId: 'isolated-automation', endpoint: 'https://isolated.example.invalid/test', secret: '', cloudReady: true, automationVerified: true }));
  });
  const rejected = await new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port: Number(output.trim()) });
    let raw = '';
    socket.once('connect', () => socket.write(Buffer.from(`POST /save HTTP/1.1\r\nHost: 127.0.0.1:${Number(output.trim())}\r\nOrigin: ${base}\r\nContent-Type: application/json\r\nX-Settings-CSRF: ${invalid}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`, 'latin1')));
    socket.on('data', chunk => { raw += chunk; });
    socket.once('error', error => resolve({ error: error.code }));
    socket.once('close', () => resolve({ status: Number(raw.match(/^HTTP\/1\.1 (\d+)/)?.[1]) || undefined, error: raw ? undefined : 'empty_response' }));
  });
  if (rejected.error) await Promise.race([exit, new Promise(resolve => setTimeout(resolve, 200))]);
  assert.equal(rejected.status, 403, JSON.stringify({ rejected, childExitCode: child.exitCode, stderr }));
  assert.equal(child.exitCode, null);
  assert.equal((await request(token)).status, 204);
  assert.equal((await fetch(base)).status, 200);
});
