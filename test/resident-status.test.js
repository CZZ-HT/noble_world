import {test} from 'node:test';
import assert from 'node:assert/strict';
import {residentStatus} from '../src/resident-status.js';

test('resident status separates ready chat from paused autonomy and masks expired state',()=>{
  assert.equal(residentStatus({presence:'online',runtime_state:'ready',autonomy_state:'paused-uncertain'}),'在线 · 可回应 · 自主行动暂停 · 结果待核对');
  assert.equal(residentStatus({presence:'online',runtime_state:'processing',autonomy_state:'enabled'}),'在线 · 正在处理 · 自主行动待命');
  assert.equal(residentStatus({presence:'online',runtime_state:'processing',autonomy_state:'processing'}),'在线 · 正在处理 · 自主行动中');
  assert.equal(residentStatus({presence:'offline',runtime_state:'ready',autonomy_state:'processing'}),'离线 · 无法即时回应');
  assert.equal(residentStatus({presence:'online',runtime_state:'ready'}),'在线 · 可回应');
});
