import {DatabaseSync} from 'node:sqlite';
import {lstatSync} from 'node:fs';
import {isAbsolute,dirname} from 'node:path';
import {parseArgs} from 'node:util';

const {values}=parseArgs({options:{file:{type:'string'},run:{type:'string'}},strict:true});
if(!values.file||!isAbsolute(values.file)||!values.run||values.run.length>200)throw Error('action_status_arguments_required');
const file=lstatSync(values.file),parent=lstatSync(dirname(values.file));
if(!file.isFile()||(file.mode&0o077)||!parent.isDirectory()||(parent.mode&0o077))throw Error('protected_action_journal_required');
const db=new DatabaseSync(values.file,{readOnly:true});
try{
  const events=db.prepare('SELECT action,tool,state,target,receipt,created FROM action_events WHERE run=? ORDER BY seq LIMIT 1001').all(values.run);
  console.log(JSON.stringify({run:values.run,truncated:events.length>1000,events:events.slice(0,1000).map(event=>({...event,target:JSON.parse(event.target),receipt:event.receipt===null?null:JSON.parse(event.receipt)}))}));
}finally{db.close();}
