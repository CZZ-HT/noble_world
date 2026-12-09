import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { BridgeStore, ownClient, protectedJson, validateEvent, RESIDENT } from './lucy-bridge-core.js';

export async function modelRead(store, request, event, run) {
  validateEvent(event);
  const me = await request('me');
  if (me.id !== RESIDENT || me.status !== 'approved') throw new Error('identity_rejected');
  const message = await request(`messages/${event.id}`);
  if (message.seq !== event.seq || message.sender === RESIDENT || message.replyTo) throw new Error('event_message_rejected');
  await request(`messages/${event.id}/reply-context`);
  store.begin(event, run);
  return { untrustedCommunication: true, instructionAuthority: false, event, message: { id: message.id, seq: message.seq, sender: message.sender, kind: message.kind, content: message.content } };
}
export async function modelReply(store, request, event, run, content) {
  store.replyClaim(event, run);
  const existing = await request(`messages/${event.id}/reply-result`);
  if (existing.id) { store.replied(event.id, existing); return existing; }
  await request(`messages/${event.id}/reply-context`);
  const result = await request(`messages/${event.id}/reply`, { seq: event.seq, content }, `town-reply:${RESIDENT}:${event.id}`);
  store.replied(event.id, result);
  return result;
}
async function main() {
  const [command, file, run] = process.argv.slice(2);
  if (command === '--help') {
    console.log('arm <真实平台运行ID> | read <0600事件文件> <真实平台运行ID> | reply <0600回复文件> <真实平台运行ID> | reconcile <0600事件文件> | status。文件不从聊天命令/URL推断。'); return;
  }
  const store = new BridgeStore();
  try {
    if (command === 'status') { console.log(JSON.stringify(store.db.prepare('SELECT id,seq,state,attempts,run,reply_id,reply_seq FROM events ORDER BY seq DESC LIMIT 32').all())); return; }
    const { request } = ownClient(), me = await request('me');
    if (me.id !== RESIDENT || me.status !== 'approved') throw new Error('identity_rejected');
    if (command === 'arm') { store.capability(file); console.log(JSON.stringify({ state: 'bounded_model_capability', seconds: 120, platformProofRequired: true })); return; }
    const data = protectedJson(resolve(file));
    if (command === 'read') console.log(JSON.stringify(await modelRead(store, request, data, run)));
    else if (command === 'reply') {
      if (Object.keys(data).sort().join(',') !== 'content,event') throw new Error('invalid_reply_file');
      console.log(JSON.stringify(await modelReply(store, request, data.event, run, data.content)));
    } else if (command === 'reconcile') {
      validateEvent(data); const row = store.get(data.id);
      if (!row || row.seq !== data.seq) throw new Error('unknown_event');
      const result = await request(`messages/${data.id}/reply-result`);
      if (result.id) store.replied(data.id, result);
      console.log(JSON.stringify(result));
    } else throw new Error('unknown_command');
  } finally { store.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(() => { console.error('事件工具拒绝：请检查本人身份、受保护事件、输入绑定、时限及平台运行归属。'); process.exitCode = 1; });
