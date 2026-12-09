export const synthetic=true;
export function ready(){return true;}
export function onMessage(message){
  return {content:`synthetic / 无模型接线测试：输入序号 ${message.seq}，文字长度 ${message.content.length}。这不是居民理解、真实回复或奖励证据。`};
}
