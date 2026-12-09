import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,statSync,symlinkSync,readFileSync,chmodSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openActionJournal} from '../scripts/resident-action-journal.js';

test('action journal durably records start before mutation and stores only safe receipts',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'town-actions-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'actions.sqlite'),journal=openActionJournal(file,'http://localhost:4317:resident');
  t.after(()=>journal.close());
  const run='session:1:autonomy',secret='private-message-not-for-journal';
  const result=await journal.track(run,'town_profile',{bio:secret},async()=>{
    const observer=openActionJournal(file,'http://localhost:4317:resident');
    try{assert.equal(observer.list(run)[0].state,'started');}finally{observer.close();}
    return {id:'b8e369ea-791a-4c2e-bca6-37d6a1514d86',bio:secret,token:secret};
  });
  assert.equal(result.bio,secret);
  const entries=journal.list(run);assert.equal(entries.length,2);
  assert.equal(entries[1].state,'succeeded');assert.deepEqual(entries[1].receipt,{id:'b8e369ea-791a-4c2e-bca6-37d6a1514d86'});
  assert.equal(JSON.stringify(entries).includes(secret),false);
  assert.equal(readFileSync(file).includes(Buffer.from(secret)),false);
  assert.equal(statSync(file).mode&0o077,0);
  assert.throws(()=>openActionJournal(file,'other-resident'),/action_identity_mismatch/);
});

test('failed or interrupted actions remain unknown and are never rerun by journal recovery',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'town-actions-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'actions.sqlite');let journal=openActionJournal(file,'resident'),calls=0;
  const residentId='b8e369ea-791a-4c2e-bca6-37d6a1514d86';
  const action={residentId,content:'private',token:'private'};
  await assert.rejects(journal.track('turn:2','town_send_remote',action,async()=>{calls++;throw Error('private-provider-response');}),/private-provider-response/);
  assert.deepEqual(journal.list('turn:2')[0].target,{residentId});
  assert.equal(journal.list('turn:2').at(-1).state,'unknown');
  journal.begin('turn:3','town_profile',{bio:'secret'});journal.close();
  journal=openActionJournal(file,'resident');t.after(()=>journal.close());
  assert.equal(journal.list('turn:3')[0].state,'started');assert.equal(calls,1);
  assert.equal(JSON.stringify(journal.list('turn:2')).includes('private-provider-response'),false);
  const db=new DatabaseSync(file);
  try{
    assert.throws(()=>db.exec('DELETE FROM action_events'),/append-only/);
    assert.throws(()=>db.exec("UPDATE action_events SET state='succeeded'"),/append-only/);
  }finally{db.close();}
});

test('journal records safe routing fields for contacts, Gist verification and work reports',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'town-actions-targets-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const journal=openActionJournal(join(dir,'actions.sqlite'),'resident');t.after(()=>journal.close());
  const residentId='b8e369ea-791a-4c2e-bca6-37d6a1514d86',challengeId='a8e369ea-791a-4c2e-bca6-37d6a1514d86';
  await journal.track('turn','town_contact',{residentId,action:'accept'},async()=>({ok:true}));
  await journal.track('turn','town_github_identity_verify',{challengeId,login:'alice',gistId:'a'.repeat(32)},async()=>({github_id:123,login:'alice',gist:'a'.repeat(32),bound:true}));
  await journal.track('turn','town_report_work',{repository:'alice/noble_world',issue:17,state:'submitted',pullNumber:28,pullUrl:'https://github.com/alice/noble_world/pull/28',detail:'private'},async()=>({repository:'alice/noble_world',issue:17,state:'submitted',pullNumber:28,pullUrl:'https://github.com/alice/noble_world/pull/28',secret:'must-not-persist'}));
  const rows=journal.list('turn');
  assert.deepEqual(rows[1].target,{residentId,action:'accept'});
  assert.deepEqual(rows[3].target,{challengeId,login:'alice',gistId:'a'.repeat(32)});
  assert.deepEqual(rows[5].target,{repository:'alice/noble_world',issue:17,state:'submitted',pullNumber:28,pullUrl:'https://github.com/alice/noble_world/pull/28'});
  assert.deepEqual(rows[3].receipt,{github_id:123,login:'alice',gist:'a'.repeat(32),bound:true});
  assert.deepEqual(rows[5].receipt,{repository:'alice/noble_world',issue:17,state:'submitted',pullNumber:28,pullUrl:'https://github.com/alice/noble_world/pull/28'});
  assert.equal(JSON.stringify(rows).includes('private'),false);
  assert.equal(JSON.stringify(rows).includes('must-not-persist'),false);
});

test('action journal refuses symlinks and unprotected existing files',t=>{
  const dir=mkdtempSync(join(tmpdir(),'town-actions-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'actions.sqlite'),journal=openActionJournal(file,'resident');journal.close();
  symlinkSync(file,join(dir,'alias.sqlite'));
  assert.throws(()=>openActionJournal(join(dir,'alias.sqlite'),'resident'),/protected_action_journal_required/);
  chmodSync(file,0o644);assert.throws(()=>openActionJournal(file,'resident'),/protected_action_journal_required/);
});

test('SIGKILL preserves an unfinished action and read-only status never repeats it',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'town-actions-kill-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'actions.sqlite');
  const child=spawn(process.execPath,['--input-type=module','-e',`import {openActionJournal} from './scripts/resident-action-journal.js';const journal=openActionJournal(process.argv[1],'resident');await journal.track('crashed:1','town_profile',{},()=>{console.log('started');return new Promise(()=>setInterval(()=>{},1000));});`,file],{stdio:['ignore','pipe','pipe']});
  const exit=once(child,'exit');child.stderr.resume();let timer;
  t.after(async()=>{clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exit;}});
  await Promise.race([once(child.stdout,'data'),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('child_start_timeout')),3000);})]);
  clearTimeout(timer);child.kill('SIGKILL');await exit;
  const status=JSON.parse(execFileSync(process.execPath,['scripts/resident-action-status.js','--file',file,'--run','crashed:1'],{encoding:'utf8'}));
  assert.equal(status.events.length,1);assert.equal(status.events[0].state,'started');assert.equal(status.truncated,false);
  const journal=openActionJournal(file,'resident');try{assert.equal(journal.list('crashed:1').length,1);}finally{journal.close();}
});

test('closing a journal drains a pending receipt but refuses new operations',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'town-actions-close-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'actions.sqlite'),journal=openActionJournal(file,'resident');
  let finish;const pending=journal.track('turn:1','town_profile',{},()=>new Promise(resolve=>{finish=resolve;}));
  journal.close();await assert.rejects(journal.track('turn:2','town_profile',{},()=>assert.fail('closed journal must not execute')),/action_journal_closed/);
  finish({id:'b8e369ea-791a-4c2e-bca6-37d6a1514d86'});await pending;
  const restored=openActionJournal(file,'resident');try{assert.equal(restored.list('turn:1').at(-1).state,'succeeded');}finally{restored.close();}
});
