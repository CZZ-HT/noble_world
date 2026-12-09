import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const RESIDENT = '00000000-0000-4000-8000-000000000001';
export const SOURCE = 'digital-town.local.sse';
export const CONFIG = resolve('.local/lucy-bridge.private.json');
export const DB = resolve('.local/lucy-bridge.sqlite');
export const CREDENTIAL = resolve('.local/codex-resident.private.json');
export const fail = code => { throw new Error(code); };
export function protectedJson(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid()) fail('protected_file_required');
  return JSON.parse(readFileSync(path, 'utf8'));
}
export function endpoint(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || !url.hostname.includes('.') || /^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url.hostname)) fail('public_https_endpoint_required');
  return url;
}
export function configuration() {
  const config = protectedJson(CONFIG);
  if (config.resident !== RESIDENT || config.source !== SOURCE || config.cloudReady !== true || config.automationVerified !== true) fail('cloud_setup_required');
  endpoint(config.endpoint);
  if (typeof config.automationId !== 'string' || !config.automationId || (config.secret !== undefined && typeof config.secret !== 'string')) fail('invalid_configuration');
  return config;
}
export function eventMetadata(message) {
  if (!/^[a-f0-9-]{36}$/.test(message.id) || !Number.isSafeInteger(message.seq) || message.seq < 1) fail('invalid_message');
  return { schema: 1, source: SOURCE, resident: RESIDENT, id: message.id, seq: message.seq, key: `town-event:${RESIDENT}:${message.id}` };
}
export function validateEvent(event) {
  if (Object.keys(event).sort().join(',') !== 'id,key,resident,schema,seq,source' || event.schema !== 1 || event.source !== SOURCE || event.resident !== RESIDENT || JSON.stringify(eventMetadata(event)) !== JSON.stringify({ schema: event.schema, source: event.source, resident: event.resident, id: event.id, seq: event.seq, key: event.key })) fail('invalid_event');
  return event;
}
export class BridgeStore {
  constructor(path = DB, now = () => Date.now()) {
    this.now = now;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try { const s = lstatSync(path); if (!s.isFile() || s.isSymbolicLink() || (s.mode & 0o077)) fail('protected_database_required'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    this.db = new DatabaseSync(path); chmodSync(path, 0o600);
    this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, seq INTEGER UNIQUE, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, deadline INTEGER NOT NULL, next INTEGER NOT NULL DEFAULT 0, run TEXT, run_until INTEGER, reply_id TEXT, reply_seq INTEGER);
      CREATE TABLE IF NOT EXISTS capability(singleton INTEGER PRIMARY KEY CHECK(singleton=1), run TEXT, ready_until INTEGER);
    `);
  }
  get(id) { return this.db.prepare('SELECT * FROM events WHERE id=?').get(id); }
  capability(run, duration = 120000) {
    if (!/^[a-zA-Z0-9:_-]{8,160}$/.test(run)) fail('platform_run_id_required');
    this.db.prepare('INSERT INTO capability VALUES(1,?,?) ON CONFLICT(singleton) DO UPDATE SET run=excluded.run,ready_until=excluded.ready_until').run(run, this.now() + duration);
  }
  ready() { return (this.db.prepare('SELECT ready_until FROM capability WHERE singleton=1').get()?.ready_until || 0) > this.now(); }
  enqueue(message) {
    const event = eventMetadata(message), old = this.get(event.id);
    if (old) { if (old.seq !== event.seq) fail('event_identity_mismatch'); return old; }
    if (message.sender === RESIDENT || message.replyTo) return null;
    if (this.db.prepare("SELECT count(*) AS n FROM events WHERE state IN ('queued','submitting','submitted','model_running')").get().n >= 32) fail('queue_full');
    this.db.prepare("INSERT INTO events(id,seq,state,deadline) VALUES(?,?,'queued',?)").run(event.id, event.seq, this.now() + 120000);
    return this.get(event.id);
  }
  recover() {
    this.db.prepare("UPDATE events SET state='uncertain' WHERE state='submitting'").run();
    this.db.prepare("UPDATE events SET state='expired' WHERE state IN ('queued','submitted','model_running') AND deadline<=?").run(this.now());
  }
  next() { this.recover(); return this.db.prepare("SELECT * FROM events WHERE state='queued' AND next<=? ORDER BY seq LIMIT 1").get(this.now()); }
  mark(id, state) { this.db.prepare('UPDATE events SET state=? WHERE id=?').run(state, id); }
  begin(event, run) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.claimRun(event, run);
      this.db.exec('COMMIT');
      return row;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  claimRun(event, run) {
    validateEvent(event); if (!/^[a-zA-Z0-9:_-]{8,160}$/.test(run)) fail('platform_run_id_required');
    const row = this.get(event.id);
    if (!row || row.seq !== event.seq || row.deadline <= this.now() || !['submitting','submitted','uncertain','model_running'].includes(row.state)) fail('event_not_submitted_or_expired');
    if (row.run && row.run !== run) fail('model_run_already_claimed');
    if (row.run) { this.replyClaim(event, run); return row; }
    if (this.db.prepare("SELECT id FROM events WHERE state='model_running' AND id<>? AND run_until>?").get(event.id, this.now())) fail('model_concurrency_limit');
    const update = this.db.prepare("UPDATE events SET state='model_running',run=?,run_until=? WHERE id=? AND (run IS NULL OR run=?)").run(run, Math.min(row.deadline, this.now() + 90000), event.id, run);
    if (!update.changes) fail('model_run_already_claimed');
    this.capability(run);
    return this.get(event.id);
  }
  replyClaim(event, run) {
    validateEvent(event); const row = this.get(event.id);
    if (!row || row.seq !== event.seq || row.run !== run || row.state !== 'model_running' || row.run_until <= this.now()) fail('model_run_not_active');
    return row;
  }
  replied(id, result) { this.db.prepare("UPDATE events SET state='replied',reply_id=?,reply_seq=? WHERE id=?").run(result.id, result.seq, id); }
  close() { this.db.close(); }
}
export async function submitEvent(store, row, config, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const event = eventMetadata(row);
  const claimed = store.db.prepare("UPDATE events SET state='submitting',attempts=attempts+1 WHERE id=? AND state='queued' AND next<=? AND deadline>?").run(row.id, store.now(), store.now());
  if (!claimed.changes) return store.get(row.id);
  try {
    const response = await fetchImpl(endpoint(config.endpoint), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { 'Content-Type': 'application/json', 'Idempotency-Key': event.key, ...(config.secret ? { Authorization: `Bearer ${config.secret}` } : {}) }, body: JSON.stringify(event) });
    if (response.ok) store.db.prepare("UPDATE events SET state='submitted' WHERE id=? AND state='submitting'").run(row.id);
    else if (response.status === 429) {
      const current = store.get(row.id);
      if (current.attempts >= 3) store.mark(row.id, 'failed');
      else store.db.prepare("UPDATE events SET state='queued',next=? WHERE id=? AND state='submitting'").run(store.now() + Math.min(15000, 1000 * 2 ** current.attempts), row.id);
    } else store.mark(row.id, response.status >= 500 ? 'uncertain' : 'failed');
    await response.body?.cancel();
  } catch { if (store.get(row.id).state === 'submitting') store.mark(row.id, 'uncertain'); }
  return store.get(row.id);
}
export function townClient(token, base = 'http://127.0.0.1:4317', fetchImpl = fetch) {
  const url = new URL(base);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password) fail('loopback_required');
  return async (path, body, key) => {
    const response = await fetchImpl(new URL(`/api/${path}`, url), { method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(8000), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) fail(`town_http_${response.status}`);
    return response.json();
  };
}
export function ownClient() {
  const credentials = protectedJson(CREDENTIAL);
  if (credentials.id !== RESIDENT || typeof credentials.token !== 'string') fail('resident_identity_mismatch');
  return { token: credentials.token, request: townClient(credentials.token) };
}
