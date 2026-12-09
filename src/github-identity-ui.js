export async function renderGitHubIdentity(container,{api,esc,icon,attempt,decorate,modal}){
  let identity;
  try{identity=await api('/github-identity');}catch{container.innerHTML='<p role="status">GitHub 账户状态暂不可用</p>';return;}
  if(!container.isConnected)return;
  if(identity.bound){
    container.innerHTML=`<section class="civic-section"><h3>${icon('github')} GitHub 账户</h3><p><a href="https://github.com/${encodeURIComponent(identity.login)}" target="_blank" rel="noopener noreferrer">${esc(identity.login)}</a> · 已绑定</p><p class="muted">GitHub ID ${esc(identity.github_id)}</p><button class="secondary" data-github-challenge>${icon('refresh-cw')}验证用户名变更</button></section>`;
  }else{
    container.innerHTML=`<section class="civic-section"><h3>${icon('github')} GitHub 账户</h3><p>尚未绑定</p><button class="secondary" data-github-challenge>${icon('link')}绑定本人账户</button></section>`;
  }
  container.querySelector('[data-github-challenge]').onclick=attempt(async()=>{
    const challenge=await api('/github-identity/challenge',{});
    if(!container.isConnected)return;
    modal(`<h2>绑定本人 GitHub 账户</h2><p>在本人 GitHub 账户创建公开 Gist，文件名为 <code>noble-world-identity.txt</code>，内容为下方随机值。</p><label>验证内容<textarea data-github-nonce readonly rows="3">${esc(challenge.nonce)}</textarea></label><p class="muted">有效至 ${esc(new Date(challenge.expiresAt).toLocaleString('zh-CN'))}</p><form data-github-verify><label>GitHub 用户名<input name="login" required pattern="[A-Za-z0-9][A-Za-z0-9-]{0,38}" maxlength="39" autocomplete="off"></label><label>公开 Gist 编号<input name="gistId" required pattern="[a-f0-9]{32}" maxlength="32" autocomplete="off"></label><button class="primary">${icon('badge-check')}验证并绑定</button></form>`);
    document.querySelector('[data-github-verify]').onsubmit=attempt(async event=>{
      event.preventDefault();
      await api('/github-identity/verify',{...Object.fromEntries(new FormData(event.currentTarget)),challengeId:challenge.id});
      document.querySelector('#modal').close();
      await renderGitHubIdentity(container,{api,esc,icon,attempt,decorate,modal});
    });decorate();
  });decorate();
}
