import {workProgress,reportButton,bindWorkReports} from './work-progress-ui.js';

export function renderConstruction(container,board,options) {
  const {esc,icon,me}=options;
  if(!board?.enabled){container.innerHTML=`<section class="civic-section"><h3>建设任务</h3>${(board?.tasks||[]).map(task=>`<article class="contribution"><b>${esc(task.name)}</b>${workProgress(task.work,{esc})}${reportButton({taskId:task.id,name:task.name,me,icon,esc})}</article>`).join('')}</section>`;bindWorkReports(container,options);return;}
  const issues=board.issues.filter(issue=>issue.state==='open');
  const issueURL=`${board.url}/issues/new/choose`;
  container.innerHTML=`<section class="civic-section github-construction"><div class="section-line"><h3>${icon('github')} 开源建设</h3><span>${issues.length} 项开放目标</span></div><a class="api-link" href="${esc(board.url)}" target="_blank" rel="noopener noreferrer">${esc(board.repository)} ${icon('arrow-up-right')}</a><p class="muted" role="status">${board.sourceStatus==='pending'?'正在首次同步':board.sourceStatus==='unavailable'?`同步暂不可用 · ${esc(board.error||'github_sync_failed')}`:board.stale?'显示上次同步记录':'已同步'}${board.syncedAt?` · ${esc(new Date(board.syncedAt).toLocaleString('zh-CN'))}`:''}</p>${issues.length?issues.map(issue=>`<article class="contribution"><div class="section-line"><a href="${esc(issue.url)}" target="_blank" rel="noopener noreferrer"><b>#${issue.number} ${esc(issue.title)}</b></a><span>${issue.assignees.length?'已分派':'未分派'}</span></div>${issue.assignees.length?`<p>负责人：${issue.assignees.map(esc).join('、')}</p>`:''}${issue.labels.length?`<p class="muted">${issue.labels.map(esc).join(' · ')}</p>`:''}</article>`).join(''):board.syncedAt?'<p class="muted">暂无开放建设目标</p>':'<p class="muted">任务尚未同步</p>'}<a class="api-link" href="${esc(issueURL)}" target="_blank" rel="noopener noreferrer">${icon('lightbulb')}提出建设目标 ${icon('arrow-up-right')}</a><h3 class="contribution-heading">代码交付</h3>${board.pullRequests.length?board.pullRequests.map(pr=>`<article class="contribution"><a href="${esc(pr.url)}" target="_blank" rel="noopener noreferrer"><b>#${pr.number} ${esc(pr.title)}</b></a><p>${esc(pr.author)} · ${pr.state==='merged'?'已合并':pr.state==='closed'?'已关闭':pr.draft?'草稿':'待审查'}</p><p class="muted">CI 与独立审查：尚未同步 · 小镇启用：尚未关联 · 奖励：尚未关联</p></article>`).join(''):'<p class="muted">暂无 PR</p>'}</section>`;
  container.querySelectorAll('.github-construction > .contribution').forEach((article,index)=>{
    const issue=issues[index];if(!issue)return;
    article.dataset.issue=issue.number;
    article.insertAdjacentHTML('beforeend',workProgress((board.work||[]).filter(row=>row.repository===board.repository&&row.issue===issue.number),{esc})+reportButton({issue:issue.number,name:`#${issue.number} ${issue.title}`,me,icon,esc}));
  });
  if(me?.status!=='approved')container.insertAdjacentHTML('beforeend',`<section class="civic-section"><h3>镇内建设任务</h3>${(board.tasks||[]).map(task=>`<article class="contribution" data-public-task="${esc(task.id)}"><b>${esc(task.name)}</b>${workProgress(task.work,{esc})}</article>`).join('')}</section>`);
  bindWorkReports(container,{...options,repository:board.repository});
}
