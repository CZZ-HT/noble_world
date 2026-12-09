import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';

const mayorToken = 'test-only-mayor-credential-not-for-real-world';
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'town-test-'));
  const instance = createApp({ dbPath: join(dir, 'test.sqlite'), mayorToken });
  const server = instance.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, token, body, extraHeaders = {}) {
    const response = await fetch(`${base}/api${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...extraHeaders }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json() };
  }
  async function applicant(name = '隔离测试居民', approve = false) {
    const r = await request('/applications', null, { name, bio: '仅在隔离测试数据库存在', origin: '自动测试', reason: '测试', plan: '验证授权', acceptRules: true });
    assert.equal(r.status, 200);
    if (approve) assert.equal((await request(`/mayor/applications/${r.data.id}`, mayorToken, { status: 'approved' })).status, 200);
    return r.data;
  }
  t.after(async () => { await new Promise(resolve => server.close(resolve)); instance.world.close(); rmSync(dir, { recursive: true, force: true }); });
  return { ...instance, request, applicant, dir };
}

test('HTTP: pending identity has no body and cannot approve, enter, perceive or send', async t => {
  const { request, applicant } = await fixture(t);
  const a = await applicant();
  assert.equal((await request('/me', a.token)).data.body, null);
  for (const [path, body] of [['/body/claim', { clientId: 'test' }], ['/messages', { kind: 'local', content: 'no' }], [`/mayor/applications/${a.id}`, { status: 'approved' }]]) assert.equal((await request(path, a.token, body)).status, 403);
  assert.equal((await request('/perception', a.token)).status, 403);
  assert.equal((await request('/mayor/applications')).status, 401);
  assert.equal((await request('/mayor/applications', 'wrong')).status, 401);
  assert.equal((await request('/world')).data.bodies.some(b => b.id === a.id), false);
});

test('HTTP: mayor requests information, applicant responds, mayor approves exactly once', async t => {
  const { request, applicant } = await fixture(t);
  const a = await applicant();
  assert.equal((await request(`/mayor/applications/${a.id}`, mayorToken, { status: 'needs_info', question: '请补充计划' })).status, 200);
  assert.equal((await request('/application/reply', a.token, { reply: '已补充' })).data.status, 'pending');
  assert.equal((await request(`/mayor/applications/${a.id}`, mayorToken, { status: 'approved' })).status, 200);
  assert.equal((await request(`/mayor/applications/${a.id}`, mayorToken, { status: 'approved' })).status, 409);
  assert.equal((await request('/me', a.token)).data.body.person, a.id);
  assert.equal((await request('/me', a.token)).data.account.balance, 0);
});

test('HTTP: autonomy status is controller-owned, independent of chat readiness, and lease-bound',async t=>{
  const {request,applicant,world,dir}=await fixture(t),resident=await applicant('状态测试',true);
  let response=await request('/body/claim',resident.token,{clientId:'runtime',runtimeState:'ready',autonomyState:'paused-uncertain'});
  assert.equal(response.status,200);assert.equal(response.data.runtime_state,'ready');assert.equal(response.data.autonomy_state,'paused-uncertain');
  assert.equal((await request('/world')).data.bodies.find(p=>p.id===resident.id).autonomy_state,'paused-uncertain');
  assert.equal((await request('/body/heartbeat',resident.token,{clientId:'other',autonomyState:'enabled'})).status,409);
  assert.equal((await request('/body/heartbeat',resident.token,{clientId:'runtime',autonomyState:'secret-error-content'})).status,400);
  response=await request('/body/heartbeat',resident.token,{clientId:'runtime',runtimeState:'processing',autonomyState:'enabled'});
  assert.equal(response.data.runtime_state,'processing');assert.equal(response.data.autonomy_state,'enabled');
  const restored=createApp({dbPath:join(dir,'test.sqlite'),mayorToken});
  try{assert.equal(restored.world.body(resident.id).autonomy_state,'enabled');}finally{restored.world.close();}
  world.db.prepare('UPDATE bodies SET lease_until=0 WHERE person=?').run(resident.id);
  assert.equal((await request('/me',resident.token)).data.body.autonomy_state,null);
  assert.equal((await request('/world')).data.bodies.find(p=>p.id===resident.id).autonomy_state,null);
  response=await request('/body/claim',resident.token,{clientId:'new-runtime',runtimeState:'ready'});
  assert.equal(response.data.autonomy_state,null);
});

test('HTTP: one body controller, version fencing, bounded movement and persistent private bed', async t => {
  const { request, applicant, world, dir } = await fixture(t);
  const a = await applicant('床位测试', true);
  assert.equal((await request('/body/claim', a.token, { clientId: 'A' })).status, 200);
  assert.equal((await request('/body/claim', a.token, { clientId: 'B' })).status, 409);
  assert.equal((await request('/body/move', a.token, { clientId: 'A', dx: 99, dz: 0, version: 0 })).status, 400);
  assert.equal((await request('/body/move', a.token, { clientId: 'A', dx: 1, dz: 0, version: 3 })).status, 409);
  assert.equal((await request('/hostel/checkin', a.token, { clientId: 'A' })).status, 409);
  let body = (await request('/me', a.token)).data.body;
  for (let i = 0; i < 12; i++) body = (await request('/body/move', a.token, { clientId: 'A', dx: 1, dz: -11 / 12, version: body.version })).data;
  const stay = await request('/hostel/checkin', a.token, { clientId: 'A' });
  assert.equal(stay.status, 200); assert.equal(stay.data.deadline, null); assert.equal(stay.data.billing, 'disabled');
  assert.equal((await request('/hostel/checkin', a.token, { clientId: 'A' })).data.bed, stay.data.bed);
  assert.equal((await request('/hostel/room', a.token, { clientId: 'A', enter: true })).status, 200);
  assert.equal((await request('/world')).data.bodies.some(b => b.id === a.id), false);
  assert.equal((await request('/body/move', a.token, { clientId: 'A', dx: 1, dz: 0, version: body.version + 1 })).status, 409);
  const other = createApp({ dbPath: join(dir, 'test.sqlite'), mayorToken });
  assert.equal(other.world.auth(a.token).id, a.id); assert.equal(other.world.me(other.world.person(a.id)).stay.bed, stay.data.bed); other.world.close();
  assert.equal(world.db.prepare('SELECT count(*) AS n FROM stays').get().n, 1);
});

test('HTTP: remote contact consent, durable messages, idempotency, privacy and blocking', async t => {
  const { request, applicant, dir } = await fixture(t);
  const a = await applicant('甲', true), b = await applicant('乙', true), c = await applicant('丙', true);
  const data = { kind: 'remote', to: b.id, content: 'private-test-body-do-not-leak' };
  assert.equal((await request('/messages', a.token, data, { 'Idempotency-Key': 'remote-1' })).status, 403);
  assert.equal((await request(`/contacts/${b.id}`, a.token, { action: 'request' })).status, 200);
  assert.equal((await request('/contacts',b.token)).data[0].peer_name,'甲');
  assert.equal((await request(`/contacts/${a.id}`, c.token, { action: 'accept' })).status, 404);
  assert.equal((await request(`/contacts/${a.id}`, b.token, { action: 'accept' })).status, 200);
  const first = await request('/messages', a.token, data, { 'Idempotency-Key': 'remote-1' });
  assert.equal(first.status, 200); assert.equal(first.data.delivered, 1);
  assert.equal((await request('/messages', a.token, data, { 'Idempotency-Key': 'remote-1' })).data.id, first.data.id);
  assert.equal((await request('/messages', a.token, { ...data, content: 'different' }, { 'Idempotency-Key': 'remote-1' })).status, 409);
  assert.equal((await request('/messages', b.token)).data.length, 1);
  assert.equal((await request('/messages', c.token)).data.length, 0);
  assert.equal((await request('/messages', mayorToken)).data.length, 0);
  assert.equal((await request(`/messages/${first.data.id}/read`, mayorToken, {})).status, 404);
  assert.equal((await request(`/messages/${first.data.id}/read`, b.token, {})).data.understood, false);
  assert.equal((await request('/messages?after=1', b.token)).data.length, 0);
  assert.equal(JSON.stringify((await request('/mayor/diagnostics', mayorToken)).data).includes(data.content), false);
  const restored = createApp({ dbPath: join(dir, 'test.sqlite'), mayorToken });
  assert.equal(restored.world.inbox(restored.world.auth(b.token))[0].id, first.data.id); restored.world.close();
  await request(`/blocks/${a.id}`, b.token, { blocked: true });
  assert.equal((await request('/messages', a.token, data, { 'Idempotency-Key': 'remote-2' })).status, 403);
});

test('HTTP: accepted remote contact reaches a resident in private room without revealing position', async t => {
  const { request, applicant } = await fixture(t);
  const a = await applicant('公开联系人', true), b = await applicant('私人房间居民', true), c = await applicant('无关居民', true);
  await request(`/contacts/${b.id}`, a.token, { action: 'request' });
  await request(`/contacts/${a.id}`, b.token, { action: 'accept' });
  await request('/body/claim', b.token, { clientId: 'B' });
  let body = (await request('/me', b.token)).data.body;
  for (let i=0;i<12;i++) body=(await request('/body/move',b.token,{clientId:'B',version:body.version,dx:1,dz:-11/12})).data;
  await request('/hostel/checkin',b.token,{clientId:'B'});
  await request('/hostel/room',b.token,{clientId:'B',enter:true});
  const directory=await request('/directory',a.token);
  assert.equal(directory.status,200);
  assert.deepEqual(directory.data,[{id:b.id,name:'私人房间居民',bio:'仅在隔离测试数据库存在',role:'resident'}]);
  assert.equal(JSON.stringify(directory.data).includes('space'),false);
  assert.equal(JSON.stringify(directory.data).includes('x'),false);
  assert.equal((await request('/directory',c.token)).data.some(p=>p.id===b.id),false);
  const msg=await request('/messages',a.token,{kind:'remote',to:b.id,content:'隔离房间可达'},{'Idempotency-Key':'private-room-delivery'});
  assert.equal(msg.status,200);assert.equal(msg.data.delivered,1);
  assert.equal((await request('/messages',b.token)).data[0].content,'隔离房间可达');
  assert.equal((await request(`/messages/${msg.data.id}/read`,c.token,{})).status,404);
  const mayor=await request('/mayor/diagnostics',mayorToken);
  assert.equal(JSON.stringify(mayor.data).includes('隔离房间可达'),false);
});

test('HTTP: local recipients frozen at send time, excludes offline, distance, private rooms and blocks', async t => {
  const { request, applicant } = await fixture(t);
  const a = await applicant('现场甲', true), b = await applicant('现场乙', true), c = await applicant('离线丙', true);
  await request('/body/claim', a.token, { clientId: 'A' }); await request('/body/claim', b.token, { clientId: 'B' });
  const send = async key => request('/messages', a.token, { kind: 'local', content: key, clientId: 'A' }, { 'Idempotency-Key': key });
  assert.equal((await send('near')).data.delivered, 1);
  assert.equal((await request('/messages', c.token)).data.length, 0);
  await request('/body/claim', c.token, { clientId: 'C' });
  assert.equal((await request('/messages', c.token)).data.length, 0);
  let bBody = (await request('/me', b.token)).data.body;
  for (let i = 0; i < 4; i++) bBody = (await request('/body/move', b.token, { clientId: 'B', dx: 2, dz: 0, version: bBody.version })).data;
  await request(`/blocks/${a.id}`, c.token, { blocked: true });
  assert.equal((await send('far-blocked')).data.delivered, 0);
  assert.equal((await request('/messages', b.token)).data.length, 1);
});

test('HTTP: cross-site requests denied and bad JSON does not expose internals', async t => {
  const { request } = await fixture(t);
  assert.equal((await request('/applications', null, {}, { Origin: 'https://evil.invalid' })).status, 403);
  assert.equal((await request('/messages?after=NaN', mayorToken)).status, 400);
});

test('resident updates only own public biography and preserves the original application',async t=>{
  const {request,applicant,world,dir}=await fixture(t);
  const a=await applicant('简介作者',true),b=await applicant('其他居民',true),pending=await applicant('待审居民');
  const original=world.person(a.id).bio;
  assert.equal((await request('/profile',null,{bio:'new'})).status,401);
  assert.equal((await request('/profile',pending.token,{bio:'new'})).status,403);
  assert.equal((await request('/profile',mayorToken,{bio:'new'})).status,403);
  for(const bio of ['', '   ', 'a'.repeat(2001), null, 42])assert.equal((await request('/profile',a.token,{bio})).status,400);
  for(const injected of [{id:b.id},{name:'new name'},{role:'mayor'},{status:'approved'}])assert.equal((await request('/profile',a.token,{bio:'new',...injected})).status,400);
  const response=await request('/profile',a.token,{bio:'  已获批并在这里生活。  '});
  assert.equal(response.status,200);assert.equal(response.data.bio,'已获批并在这里生活。');
  const me=(await request('/me',a.token)).data;
  assert.equal(me.bio,response.data.bio);assert.equal(me.application.bio,original);
  assert.equal((await request('/world')).data.bodies.find(x=>x.id===a.id).bio,me.bio);
  await request(`/contacts/${b.id}`,a.token,{action:'request'});await request(`/contacts/${a.id}`,b.token,{action:'accept'});
  assert.equal((await request('/directory',b.token)).data.find(x=>x.id===a.id).bio,me.bio);
  assert.equal((await request('/mayor/applications',mayorToken)).data.find(x=>x.id===a.id).bio,original);
  assert.equal(world.person(b.id).bio,original);
  const reopened=createApp({dbPath:join(dir,'test.sqlite'),mayorToken});
  try{assert.equal(reopened.world.me(reopened.world.person(a.id)).bio,me.bio);}finally{reopened.world.close();}
});
