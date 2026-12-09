export function residentStatus(person) {
  if(person.presence!=='online')return '离线 · 无法即时回应';
  const chat=person.runtime_state==='processing'?'在线 · 正在处理':person.runtime_state==='ready'?'在线 · 可回应':'在线 · 手动连接';
  const autonomy={disabled:'自主行动未启用',enabled:'自主行动待命',processing:'自主行动中','paused-uncertain':'自主行动暂停 · 结果待核对'}[person.autonomy_state];
  return autonomy?`${chat} · ${autonomy}`:chat;
}
