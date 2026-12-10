import { renderGitHubIdentity } from './github-identity-ui.js';
import {workProgress,reportButton,bindWorkReports} from './work-progress-ui.js';

export function civicUI({api,esc,icon,attempt,decorate,modal,refresh,getMe}) {
  const $=s=>document.querySelector(s);
  const status=c=>c.state==='completed'?(c.payment_id?'已完成 · 已支付 10 金币':'已完成 · 10 金币待支付'):c.state==='closed'?'已关闭':c.mayor_confirmed_by?'镇长已确认 · 待核验合并':c.decision==='approved'?'已审核 · 待合并':c.decision==='rejected'?'审核未通过':'待独立审核与最终确认';
  const formFields=c=>`<label>贡献标题<input name="title" required maxlength="160" value="${esc(c?.title||'')}"></label><label>代码提交 SHA<input name="commit" required pattern="[a-f0-9]{40}" value="${esc(c?.commit_sha||'')}"></label><label>目标基线 SHA<input name="base" required pattern="[a-f0-9]{40}" value="${esc(c?.base_sha||'')}"></label>`;
  function submit(c,taskId) {
    modal(`<h2>${c?'更新代码版本':'提交贡献'}</h2><form id="contribution-form">${formFields(c)}<button class="primary wide">${icon('git-pull-request')}提交</button></form>`);
    const key=crypto.randomUUID();
    $('#contribution-form').onsubmit=attempt(async e=>{e.preventDefault();await api(c?`/contributions/${c.id}/versions`:'/contributions',{...Object.fromEntries(new FormData(e.target)),taskId:taskId||c?.task||'build-world'},{headers:{'Idempotency-Key':key}});$('#modal').close();await refresh();});
  }
  async function hall(container) {
    const me=getMe(), tasks=await api('/tasks'), task=tasks.find(t=>t.id==='build-world'), items=await api('/contributions');
    container.innerHTML=`<section class="civic-section"><div class="section-line"><h3>${icon('git-merge')} ${esc(task.name)}</h3><strong class="reward">10 金币 / 份</strong></div><p class="muted">长期任务 · Lucy 审核并合并后结算</p><dl><dt>目标分支</dt><dd class="mono">${esc(task.branch)}</dd><dt>仓库身份</dt><dd class="mono">${esc(task.repoIdentity)}</dd></dl>${!task.reviewerReady?'<p class="muted">Lucy 审核身份尚未配置</p>':''}${me.role==='resident'?`<button id="task-action" class="primary wide">${icon(task.accepted?'git-pull-request':'handshake')}${task.accepted?'提交新贡献':'自愿接取'}</button>`:''}<h3 class="contribution-heading">${me.role==='resident'?'我的贡献':'贡献审核'}</h3>${items.length?items.map(c=>`<article class="contribution"><div class="section-line"><b>${esc(c.title)}</b><span>v${c.current_version}</span></div><p>${esc(c.name)} · ${status(c)}</p><code>${esc(c.commit_sha)}</code>${c.note?`<p>${esc(c.note)}</p>`:''}<div class="actions wrap-actions"><button data-history="${c.id}" class="secondary" title="版本记录">${icon('history')}</button>${me.role!=='mayor'?`<button data-diff="${c.id}" class="secondary" title="查看代码差异">${icon('file-diff')}</button>`:''}${c.state==='open'&&me.role==='resident'?`<button data-version="${c.id}" class="secondary" title="更新版本">${icon('git-commit-horizontal')}</button>`:''}${c.state==='open'&&me.role==='reviewer'&&!c.decision?`<button data-review="${c.id}" class="primary">${icon('check')}审核</button>`:''}${c.state==='open'&&me.role==='reviewer'&&c.decision==='approved'?`<button data-merge="${c.id}" class="primary">${icon('git-merge')}核验合并</button>`:''}${c.state==='open'&&me.role!=='mayor'?`<button data-close="${c.id}" class="secondary" title="关闭贡献">${icon('x')}</button>`:''}</div></article>`).join(''):'<p class="muted">暂无贡献</p>'}</section>`;
    if(me.role==='mayor')container.querySelector('.muted').textContent='长期任务 · 独立审核与最终确认后核验结算';
    const board=document.createElement('section');board.className='civic-section';
    const specific=tasks.filter(t=>t.id!=='build-world'&&t.state!=='completed');
    board.innerHTML=`<div class="section-line"><h3>${icon('list-todo')} 建设任务</h3><span>${specific.length} 项</span></div>${me.role==='resident'?`<button id="propose-task" class="secondary wide">${icon('lightbulb')}提出建设目标</button>`:''}${specific.length?specific.map(t=>`<article class="contribution"><div class="section-line"><b>${esc(t.name)}</b><span>${t.claimedByMe?'由我领取':t.available?'可领取':'已被领取'} · ${t.reward} 金币</span></div><p>${esc(t.objective)}</p><p>验收：${esc(t.acceptance)}</p>${t.claimedByMe?`<button data-submit-task="${esc(t.id)}" class="primary">提交成果</button><button data-release-task="${esc(t.id)}" class="secondary">释放任务</button>`:t.available&&me.role==='resident'&&!t.activeTask?`<button data-accept-task="${esc(t.id)}" class="primary">领取任务</button>`:''}</article>`).join(''):'<p class="muted">暂无具体建设任务。</p>'}`;
    container.prepend(board);
    const progressOptions={api,esc,icon,attempt,decorate,modal,refresh,me,repository:(await api('/construction')).repository};
    const mainProgress=document.createElement('div');mainProgress.className='task-work';
    mainProgress.innerHTML=workProgress(task.work,{esc})+reportButton({taskId:task.id,name:task.name,me,icon,esc});
    board.nextElementSibling.querySelector('.section-line').after(mainProgress);
    board.querySelectorAll('.contribution').forEach((article,index)=>{
      const target=specific[index];article.dataset.task=target.id;
      article.insertAdjacentHTML('beforeend',workProgress(target.work,{esc})+reportButton({taskId:target.id,name:target.name,me,icon,esc}));
    });
    bindWorkReports(container,progressOptions);
    board.querySelectorAll('[data-accept-task]').forEach(b=>b.onclick=attempt(async()=>{await api(`/tasks/${b.dataset.acceptTask}/accept`,{});await refresh();}));
    board.querySelectorAll('[data-release-task]').forEach(b=>b.onclick=attempt(async()=>{await api(`/tasks/${b.dataset.releaseTask}/release`,{});await refresh();}));
    board.querySelectorAll('[data-submit-task]').forEach(b=>b.onclick=()=>submit(null,b.dataset.submitTask));
    if($('#propose-task'))$('#propose-task').onclick=()=>{modal(`<h2>提出建设目标</h2><form id="task-proposal"><label>任务名称<input name="name" required minlength="4" maxlength="100"></label><label>建设目标<textarea name="objective" required minlength="20" maxlength="1200"></textarea></label><label>验收条件<textarea name="acceptance" required minlength="20" maxlength="1200"></textarea></label><button class="primary wide">公开任务</button></form>`);$('#task-proposal').onsubmit=attempt(async e=>{e.preventDefault();await api('/tasks',Object.fromEntries(new FormData(e.target)));$('#modal').close();await refresh();});};
    if(!task.reviewerLinked){const notice=document.createElement('p');notice.className='muted';notice.textContent='Lucy 审核通道尚待主体绑定；镇长可另行审阅已登记的独立报告';container.querySelector('section').prepend(notice);}
    if(me.role==='mayor')for(const c of items.filter(c=>c.state==='open')){
      const article=[...container.querySelectorAll('.contribution')].find(el=>el.querySelector('[data-history]')?.dataset.history===c.id);
      const button=document.createElement('button');button.className='primary';button.dataset.mayorMaterial=c.id;button.innerHTML=`${icon('file-check')}审阅独立报告`;
      button.onclick=attempt(async()=>{
        const m=await api(`/mayor/contributions/${c.id}/material`);
        modal(`<h2>贡献最终确认 · v${m.version}</h2><dl><dt>提交</dt><dd class="mono">${esc(m.commit)}</dd><dt>基线</dt><dd class="mono">${esc(m.base)}</dd><dt>独立技术审核</dt><dd>${esc(m.reviewer)}</dd><dt>报告 SHA-256</dt><dd class="mono">${esc(m.reportHash)}</dd></dl><p>${esc(m.summary)}</p><details><summary>独立报告全文</summary><pre class="code-diff">${esc(m.report)}</pre></details>${m.confirmation?'<p>镇长已确认此版本</p>':`<form id="mayor-confirm-form"><label class="checkbox"><input type="checkbox" name="accept" required>本人接受此精确版本及独立技术报告</label><button class="primary wide" ${m.ready?'':'disabled'}>确认接受贡献</button></form>`}${m.confirmation?'<form id="mayor-merge-form"><label>已实际合并的完整 SHA<input name="mergeCommit" required pattern="[a-f0-9]{40}"></label><button class="secondary wide">核验合并并结算</button></form>':''}`);
        if($('#mayor-confirm-form'))$('#mayor-confirm-form').onsubmit=attempt(async e=>{e.preventDefault();await api(`/mayor/contributions/${c.id}/confirm`,{version:m.version,commit:m.commit,base:m.base,reportHash:m.reportHash,accept:true});$('#modal').close();await refresh();});
        if($('#mayor-merge-form'))$('#mayor-merge-form').onsubmit=attempt(async e=>{e.preventDefault();await api(`/mayor/contributions/${c.id}/merge`,Object.fromEntries(new FormData(e.target)));$('#modal').close();await refresh();});
      });article.querySelector('.actions').append(button);
    }
    if($('#task-action'))$('#task-action').onclick=attempt(async()=>{if(task.accepted)submit();else{await api('/tasks/build-world/accept',{});await refresh();}});
    container.querySelectorAll('[data-version]').forEach(b=>b.onclick=()=>submit(items.find(c=>c.id===b.dataset.version)));
    container.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>{modal('<h2>关闭贡献</h2><button id="confirm-close" class="primary wide">确认关闭</button>');$('#confirm-close').onclick=attempt(async()=>{await api(`/contributions/${b.dataset.close}/close`,{});$('#modal').close();await refresh();});});
    container.querySelectorAll('[data-history]').forEach(b=>b.onclick=attempt(async()=>{const rows=await api(`/contributions/${b.dataset.history}/versions`);modal(`<h2>版本记录</h2>${rows.map(v=>`<article class="contribution"><b>v${v.number}</b><p class="mono">${esc(v.commit_sha)}</p><p>${v.decision==='approved'?'审核通过':v.decision==='rejected'?'未通过':'未审核'}${v.number===items.find(c=>c.id===b.dataset.history).current_version?' · 当前版本':' · 历史版本'}</p><p>${esc(v.note||'')}</p></article>`).join('')}`);}));
    container.querySelectorAll('[data-diff]').forEach(b=>b.onclick=attempt(async()=>{const d=await api(`/contributions/${b.dataset.diff}/diff`);modal(`<h2>代码差异 · v${d.version}</h2><p class="mono">${esc(d.commit)}</p><pre class="code-diff">${esc(d.diff)}</pre>`);}));
    container.querySelectorAll('[data-review]').forEach(b=>b.onclick=()=>{const c=items.find(c=>c.id===b.dataset.review);modal(`<h2>审核贡献 · v${c.current_version}</h2><p class="mono">${esc(c.commit_sha)}</p><form id="review-form"><label>结论<select name="decision"><option value="approved">通过</option><option value="rejected">不通过</option></select></label><label>审核意见<textarea name="note" required maxlength="2000"></textarea></label><button class="primary wide">${icon('check')}提交审核</button></form>`);$('#review-form').onsubmit=attempt(async e=>{e.preventDefault();await api(`/contributions/${c.id}/review`,{...Object.fromEntries(new FormData(e.target)),version:c.current_version,commit:c.commit_sha});$('#modal').close();await refresh();});});
    container.querySelectorAll('[data-merge]').forEach(b=>b.onclick=()=>{modal('<h2>核验合并</h2><form id="merge-form"><label>目标分支上的合并提交 SHA<input name="mergeCommit" required pattern="[a-f0-9]{40}"></label><button class="primary wide">核验并结算</button></form>');$('#merge-form').onsubmit=attempt(async e=>{e.preventDefault();await api(`/contributions/${b.dataset.merge}/merge`,Object.fromEntries(new FormData(e.target)));$('#modal').close();await refresh();});});
    decorate();
  }
  async function account(panel) {
    const me=getMe();
    if(me?.status!=='approved'){panel.innerHTML='<p class="muted">请连接已批准的本人身份。</p>';return;}
    const a=await api('/account'), t=me.role==='mayor'?await api('/mayor/treasury'):null;
    panel.innerHTML=`<div class="stats"><div><strong>${a.balance}</strong><span>本人金币</span></div>${t?`<div><strong>${t.balance}</strong><span>市政金库 · ${t.pending} 份待支付</span></div>`:''}</div>${t?`<form id="fund-form"><h3>镇长注资</h3><label>金币数量<input name="amount" type="number" min="1" max="1000000000" step="1" required></label><label>注资凭据编号<input name="reference" required maxlength="128"></label><label>备注<input name="note" required maxlength="1000"></label><button class="primary wide">${icon('circle-plus')}确认注资</button></form><button id="settle" class="secondary wide">${icon('refresh-cw')}清偿待支付奖励</button>`:''}<h3 class="contribution-heading">${t?'市政账本':'本人流水'}</h3>${(t?t.ledger:a.ledger).map(l=>`<article class="ledger-row"><div class="section-line"><b>${l.kind==='fund'?'注资':l.kind==='reward'?'奖励支出':'贡献奖励'}</b><strong>${l.kind==='reward'?'-':'+'}${l.amount}</strong></div><p>${esc(l.note)}</p><small>${esc(l.created)}</small><p class="mono">${esc(l.id)}</p></article>`).join('')||'<p class="muted">暂无流水</p>'}`;
    if(t){let key=crypto.randomUUID();$('#fund-form').onsubmit=attempt(async e=>{e.preventDefault();const d=Object.fromEntries(new FormData(e.target));await api('/mayor/treasury/fund',{...d,amount:Number(d.amount)},{headers:{'Idempotency-Key':key}});key=crypto.randomUUID();await refresh();});$('#settle').onclick=attempt(async()=>{await api('/mayor/treasury/settle',{});await refresh();});
      const task=(await api('/tasks'))[0];if(!task.reviewerLinked){const form=document.createElement('form');form.id='reviewer-bind';form.innerHTML='<h3>确认 Lucy 居民主体</h3><label>已批准的本人居民 ID<input name="residentId" required></label><button class="secondary wide">确认绑定审核身份</button>';form.onsubmit=attempt(async e=>{e.preventDefault();await api('/mayor/reviewer-resident',Object.fromEntries(new FormData(form)));await refresh();});panel.prepend(form);}
    }
    if(me.role==='resident'){
      const identity=document.createElement('div');panel.append(identity);
      await renderGitHubIdentity(identity,{api,esc,icon,attempt,decorate,modal});
    }
    decorate();
  }
  return {hall,account};
}
