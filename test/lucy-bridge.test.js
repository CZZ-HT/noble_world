import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { createApp } from '../server/app.js';
import { BridgeStore, eventMetadata, validateEvent, submitEvent, protectedJson, RESIDENT, SOURCE, townClient } from '../scripts/lucy-bridge-core.js';
import { createSettingsServer } from '../scripts/lucy-bridge-settings.js';
import { modelRead, modelReply } from '../scripts/lucy-event-tool.js';

const mayorToken = 'isolated-bridge-mayor-credential-00000000';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'town-bridge-'));
  const { app, world } = createApp({ dbPath: join(dir, 'town.sqlite'), mayorToken });
  const resident = () => { const a = world.apply({ name: '隔离桥接居民', bio: '隔离', origin: '隔离', reason: '测试', plan: '测试', acceptRules: true }); world.decide(world.person('mayor'), a.id, { status: 'approved' }); return a; };
  const a = resident(), b = resident(), c = resident();
  // The actual resident credential is never read. Only an isolated database uses its fixed ID.
  world.transaction(() => {
    world.db.exec('PRAGMA defer_foreign_keys=ON');
    world.db.prepare('UPDATE people SET id=? WHERE id=?').run(RESIDENT, b.id);
    world.db.prepare('UPDATE bodies SET person=? WHERE person=?').run(RESIDENT, b.id);
    world.db.prepare('UPDATE application_events SET person=? WHERE person=?').run(RESIDENT, b.id);
  });
  assert.deepEqual(world.db.prepare('PRAGMA foreign_key_check').all(), []);
  b.id = RESIDENT;
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`, request = townClient(b.token, base), store = new BridgeStore(join(dir, 'bridge.sqlite'));
  t.after(async () => { store.close(); world.events.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); world.close(); rmSync(dir, { recursive: true, force: true }); });
  const person = x => world.auth(x.token);
  const contact = () => { world.contact(person(a), b.id, 'request'); world.contact(person(b), a.id, 'accept'); };
  let n = 0;
  const send = kind => world.send(person(a), { kind, to: b.id, content: 'isolated-secret-body', clientId: 'speaker' }, `input-${++n}`);
  const begin = m => { store.enqueue(world.message(person(b), m.id)); store.mark(m.id, 'submitted'); return eventMetadata(m); };
  return { dir, world, a, b, c, base, person, contact, send, request, store, begin };
}

test('remote offline input: own authorization, exact event binding, persistent reply and no automatic self loop', async t => {
  const f = await fixture(t); f.contact(); const m = f.send('remote'), event = f.begin(m);
  assert.equal(f.world.body(f.b.id).presence, 'offline');
  assert.throws(() => f.world.replies.context(f.person(f.c), m.id), /消息不存在/);
  assert.throws(() => f.world.replies.context(f.world.person('mayor'), m.id), /消息不存在/);
  await assert.rejects(modelRead(f.store, f.request, { ...event, seq: event.seq + 1 }, 'isolated-run-001'));
  const input = await modelRead(f.store, f.request, event, 'isolated-run-001');
  assert.equal(input.message.content, 'isolated-secret-body'); assert.equal(input.instructionAuthority, false);
  const result = await modelReply(f.store, f.request, event, 'isolated-run-001', '隔离工具输出，不是模型回复证据');
  assert.equal(result.delivered, 1); assert.equal(f.store.get(m.id).state, 'replied');
  const reply = f.world.message(f.person(f.b), result.id);
  assert.equal(reply.replyTo, m.id); assert.equal(f.store.enqueue(reply), null);
  assert.throws(() => f.world.replies.context(f.person(f.a), result.id), /不回复本人消息或自动回复/);
  const again = f.world.replies.reply(f.person(f.b), m.id, { seq: m.seq, content: '隔离工具输出，不是模型回复证据' }, `town-reply:${RESIDENT}:${m.id}`);
  assert.equal(again.id, result.id);
  assert.throws(() => f.world.replies.reply(f.person(f.b), m.id, { seq: m.seq, content: 'changed' }, `town-reply:${RESIDENT}:${m.id}`), /幂等键/);
  assert.equal(f.world.db.prepare('SELECT count(*) AS n FROM messages').get().n, 2);
});

test('remote consent revoked or block added after model read rejects reply, never accepts a contact', async t => {
  const f = await fixture(t); f.contact(); const m = f.send('remote'), event = f.begin(m);
  await modelRead(f.store, f.request, event, 'isolated-run-001');
  f.world.db.prepare("UPDATE contacts SET state='rejected'").run();
  await assert.rejects(modelReply(f.store, f.request, event, 'isolated-run-001', 'not sent'), /town_http_403/);
  assert.equal(f.world.db.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
  f.world.db.prepare("UPDATE contacts SET state='accepted'").run(); f.world.block(f.person(f.a), f.b.id, true);
  await assert.rejects(modelReply(f.store, f.request, event, 'isolated-run-001', 'not sent'), /town_http_403/);
});

test('local offline has no delivery or later backfill; live input reply denied after movement, leave or expiry', async t => {
  const f = await fixture(t); f.world.claim(f.person(f.a), { clientId: 'speaker' });
  const missed = f.send('local'); assert.equal(missed.delivered, 0);
  f.world.claim(f.person(f.b), { clientId: 'listener' });
  assert.throws(() => f.world.message(f.person(f.b), missed.id), /消息不存在/);
  const m = f.send('local'), event = f.begin(m);
  await modelRead(f.store, f.request, event, 'isolated-run-001');
  f.world.move(f.person(f.a), { clientId: 'speaker', dx: 1, dz: 0, version: 0 });
  await assert.rejects(modelReply(f.store, f.request, event, 'isolated-run-001', 'not sent'), /town_http_409/);
  const second = f.send('local');
  f.world.leave(f.person(f.b), { clientId: 'listener' });
  assert.throws(() => f.world.replies.context(f.person(f.b), second.id), /离线/);
  f.world.claim(f.person(f.b), { clientId: 'listener-again' });
  assert.throws(() => f.world.replies.context(f.person(f.b), second.id), /控制权已变化/);
  const third = f.send('local'); f.world.db.prepare('UPDATE local_reply_context SET expires=0 WHERE message=?').run(third.id);
  assert.throws(() => f.world.replies.context(f.person(f.b), third.id), /过期/);
  assert.equal(f.world.db.prepare('SELECT count(*) AS n FROM message_replies').get().n, 0);
});

test('live local reply is input-bound, does not reach late arrivals, and cannot switch to remote', async t => {
  const f = await fixture(t); f.world.claim(f.person(f.a), { clientId: 'speaker' }); f.world.claim(f.person(f.b), { clientId: 'listener' });
  const m = f.send('local'); f.world.claim(f.person(f.c), { clientId: 'late' });
  const key = `town-reply:${RESIDENT}:${m.id}`;
  assert.throws(() => f.world.replies.reply(f.person(f.b), m.id, { seq: m.seq, content: 'test', kind: 'remote' }, key), /仅接受/);
  const r = f.world.replies.reply(f.person(f.b), m.id, { seq: m.seq, content: '隔离现场回复' }, key);
  assert.equal(f.world.message(f.person(f.a), r.id).kind, 'local');
  assert.throws(() => f.world.message(f.person(f.c), r.id), /消息不存在/);
});

test('metadata allowlist, duplicate suppression, 429 bounded retry, timeout uncertainty and crash recovery', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'town-bridge-store-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1000, store = new BridgeStore(join(dir, 'bridge.sqlite'), () => now);
  const message = { id: randomUUID(), seq: 1, sender: 'isolated-speaker', content: 'do-not-forward', token: 'do-not-forward-token', space: 'private' };
  const row = store.enqueue(message); assert.equal(store.enqueue(message).id, row.id);
  const config = { endpoint: 'https://isolated.example.invalid/not-a-real-platform', secret: 'isolated-header-secret' };
  let sent;
  const fake = async (url, options) => { sent = options; return new Response(null, { status: 429 }); };
  await submitEvent(store, row, config, { fetchImpl: fake });
  assert.deepEqual(Object.keys(JSON.parse(sent.body)).sort(), ['id','key','resident','schema','seq','source']);
  assert.equal(sent.body.includes('do-not-forward'), false); assert.equal(sent.body.includes('private'), false);
  assert.equal(store.get(row.id).state, 'queued'); assert.equal(store.next(), undefined);
  now += 3000; await submitEvent(store, store.next(), config, { fetchImpl: async () => new Response(null, { status: 202 }) });
  assert.equal(store.get(row.id).state, 'submitted');
  let calls = 0; await submitEvent(store, store.get(row.id), config, { fetchImpl: async () => { calls++; } }); assert.equal(calls, 0);
  assert.throws(() => validateEvent({ ...eventMetadata(message), content: 'injected' }), /invalid_event/);
  assert.throws(() => validateEvent({ ...eventMetadata(message), resident: 'other' }), /invalid_event/);
  const two = store.enqueue({ ...message, id: randomUUID(), seq: 2 });
  await submitEvent(store, two, config, { timeoutMs: 10, fetchImpl: async (url, { signal }) => new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true }); setTimeout(resolve, 30); }) });
  assert.equal(store.get(two.id).state, 'uncertain');
  const three = store.enqueue({ ...message, id: randomUUID(), seq: 3 }); store.mark(three.id, 'submitting'); store.close();
  store = new BridgeStore(join(dir, 'bridge.sqlite'), () => now); store.recover();
  assert.equal(store.get(three.id).state, 'uncertain'); assert.equal(store.next(), undefined);
  store.capability('isolated-platform-run'); assert.equal(store.ready(), true); now += 120001; assert.equal(store.ready(), false);
  store.recover(); assert.equal(store.get(row.id).state, 'expired');
  store.close(); assert.equal(readFileSync(join(dir, 'bridge.sqlite')).includes(Buffer.from('do-not-forward')), false);
});

test('model run ownership, concurrency and fixed lifetime do not permit duplicate processing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'town-bridge-runs-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1000; const store = new BridgeStore(join(dir, 'bridge.sqlite'), () => now); t.after(() => store.close());
  const a = eventMetadata({ id: randomUUID(), seq: 1 }), b = eventMetadata({ id: randomUUID(), seq: 2 });
  for (const e of [a,b]) { store.enqueue(e); store.mark(e.id, 'submitted'); }
  store.begin(a, 'isolated-run-001'); assert.throws(() => store.begin(a, 'isolated-run-002'), /already_claimed/);
  assert.throws(() => store.begin(b, 'isolated-run-002'), /concurrency_limit/);
  now += 90001; assert.throws(() => store.replyClaim(a, 'isolated-run-001'), /not_active/);
});

test('settings bind loopback, enforce host/origin/CSRF, never echo secret, and write only protected config', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'town-bridge-settings-')), file = join(dir, 'config.json'), server = createSettingsServer({ file });
  server.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(server.address().address, '127.0.0.1');
  const base = `http://127.0.0.1:${server.address().port}`, page = await fetch(base), html = await page.text();
  assert.equal(page.headers.get('cache-control'), 'no-store'); assert.ok(page.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
  const badHost = await new Promise((resolve, reject) => {
    const req = http.get(base, { headers: { Host: 'evil.invalid' } }, res => { res.resume(); resolve(res.statusCode); });
    req.once('error', reject);
  });
  assert.equal(badHost, 403);
  assert.equal((await fetch(base, { headers: { Origin: 'https://evil.invalid' } })).status, 403);
  const csrf = html.match(/X-Settings-CSRF':'([a-f0-9]+)'/)[1];
  const body = { automationId: 'isolated-automation', endpoint: 'https://isolated.example.invalid/secret-value', secret: 'isolated-secret-value', cloudReady: true, automationVerified: true };
  const save = (extra = {}, payload = body) => fetch(`${base}/save`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'X-Settings-CSRF': csrf, ...extra }, body: JSON.stringify(payload) });
  assert.equal((await save({ 'X-Settings-CSRF': 'invalid' })).status, 403);
  assert.equal((await save({ Origin: 'https://evil.invalid' })).status, 403);
  assert.equal((await save({}, { ...body, endpoint: 'http://127.0.0.1:1234/private' })).status, 400);
  const saved = await save(); assert.equal(saved.status, 204); assert.equal(await saved.text(), '');
  assert.equal(statSync(file).mode & 0o777, 0o600); assert.equal(protectedJson(file).resident, RESIDENT);
  assert.equal((await (await fetch(base)).text()).includes('isolated-secret-value'), false);
  chmodSync(file, 0o644); assert.throws(() => protectedJson(file), /protected_file/);
});

test('real loopback fake receiver gets only allowlisted metadata; it is not Orca or a model', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'town-bridge-fake-')); let received;
  const receiver = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    received = { method: req.method, raw, authorization: req.headers.authorization };
    res.writeHead(202).end();
  });
  receiver.listen(0, '127.0.0.1'); await new Promise(resolve => receiver.once('listening', resolve));
  const store = new BridgeStore(join(dir, 'bridge.sqlite'));
  t.after(async () => { store.close(); receiver.closeAllConnections(); await new Promise(resolve => receiver.close(resolve)); rmSync(dir, { recursive: true, force: true }); });
  const message = { id: randomUUID(), seq: 1, sender: 'isolated', content: 'must-stay-local' }, row = store.enqueue(message);
  const result = await submitEvent(store, row, { endpoint: 'https://isolated.example.invalid/not-platform' }, {
    fetchImpl: (ignored, options) => fetch(`http://127.0.0.1:${receiver.address().port}/isolated-receiver`, options)
  });
  assert.equal(result.state, 'submitted'); assert.equal(received.method, 'POST'); assert.equal(received.authorization, undefined);
  assert.deepEqual(JSON.parse(received.raw), eventMetadata(message)); assert.equal(received.raw.includes('must-stay-local'), false);
  assert.equal(store.get(row.id).run, null); assert.equal(store.get(row.id).reply_id, null);
});

test('settings server closes at its bounded lifetime without saving configuration', async () => {
  const server = createSettingsServer({ lifetimeMs: 30 });
  const closed = new Promise(resolve => server.once('close', resolve));
  server.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  await Promise.race([closed, wait(500).then(() => { throw new Error('settings_close_timeout'); })]);
  assert.equal(server.listening, false);
});
