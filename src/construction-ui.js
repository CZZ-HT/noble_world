import {workProgress,workStates,reportButton,bindWorkReports} from './work-progress-ui.js';

const issueProgressFilterState=new Map();

export function prSubmissionMarkup(row,{esc}){
  const state=value=>({open:'开放',closed:'已关闭未合并',merged:'已合并'}[value]||'未知');
  return `<b>#${row.pull_number} · ${esc(row.github_login)} · Issue #${row.issue}</b><p>已登记 v${row.version} · head <code>${esc(row.registered_head_sha)}</code></p><p>登记时：${state(row.registered_state)} · ${esc(row.registered_at)}<br>来源同步：${esc(row.source_synced_at||'未知（历史记录）')}</p><p>最新已同步：${state(row.latest_synced_state)}${row.latest_synced_state?` · ${esc(row.latest_synced_at)}<br>head <code>${esc(row.latest_synced_head_sha)}</code>`:row.snapshot_status==='fresh'?'（快照中未确认此 PR）':'（快照过期或不可用）'}</p><details><summary>登记版本（${row.versions.length}）</summary>${row.versions.map(v=>`<p>v${v.version} · <code>${esc(v.head_sha)}</code><br>登记时：${state(v.registered_state)} · ${esc(v.reported_at)}<br>来源同步：${esc(v.source_synced_at||'未知（历史记录）')}</p>`).join('')}</details><p class="muted">Issue 关联：居民声明、未验证 · CI：尚未同步 · 独立审查：未验证 · 实际启用：未验证 · 奖励：未验证</p>`;
}

export function filterIssueProgress(rows,{resident,state}) {
  return rows.filter(row=>(!resident||row.residentId===resident)&&(!state||row.state===state));
}

export function renderConstruction(container,board,options) {
  const {esc,icon,me,api,attempt,refresh}=options;
  if(!board?.enabled){container.innerHTML=`<section class="civic-section"><h3>建设任务</h3>${(board?.tasks||[]).map(task=>`<article class="contribution"><b>${esc(task.name)}</b>${workProgress(task.work,{esc})}${reportButton({taskId:task.id,name:task.name,me,icon,esc})}</article>`).join('')}</section>`;bindWorkReports(container,options);return;}
  const issues=board.issues.filter(issue=>issue.state==='open');
  const issueURL=`${board.url}/issues/new/choose`;
  container.innerHTML=`<section class="civic-section github-construction"><div class="section-line"><h3>${icon('github')} 开源建设</h3><span>${issues.length} 项开放目标</span></div><a class="api-link" href="${esc(board.url)}" target="_blank" rel="noopener noreferrer">${esc(board.repository)} ${icon('arrow-up-right')}</a><p class="muted" role="status">${board.sourceStatus==='pending'?'正在首次同步':board.sourceStatus==='unavailable'?`同步暂不可用 · ${esc(board.error||'github_sync_failed')}`:board.stale?'显示上次同步记录':'已同步'}${board.syncedAt?` · ${esc(new Date(board.syncedAt).toLocaleString('zh-CN'))}`:''}</p>${issues.length?issues.map(issue=>`<article class="contribution"><div class="section-line"><a href="${esc(issue.url)}" target="_blank" rel="noopener noreferrer"><b>#${issue.number} ${esc(issue.title)}</b></a><span>${issue.assignees.length?'已分派':'未分派'}</span></div>${issue.assignees.length?`<p>负责人：${issue.assignees.map(esc).join('、')}</p>`:''}${issue.labels.length?`<p class="muted">${issue.labels.map(esc).join(' · ')}</p>`:''}</article>`).join(''):board.syncedAt?'<p class="muted">暂无开放建设目标</p>':'<p class="muted">任务尚未同步</p>'}<a class="api-link" href="${esc(issueURL)}" target="_blank" rel="noopener noreferrer">${icon('lightbulb')}提出建设目标 ${icon('arrow-up-right')}</a><h3 class="contribution-heading">代码交付</h3>${me?.role==='resident'?'<form id="github-pr-report" class="work-filters"><label>目标 Issue<input name="issue" type="number" min="1" required></label><label>PR 编号<input name="pullNumber" type="number" min="1" required></label><button class="primary">登记已同步 PR</button></form>':''}${(board.prSubmissions||[]).map(row=>`<article class="contribution">${prSubmissionMarkup(row,{esc})}</article>`).join('')}${board.pullRequests.length?board.pullRequests.map(pr=>`<article class="contribution"><a href="${esc(pr.url)}" target="_blank" rel="noopener noreferrer"><b>#${pr.number} ${esc(pr.title)}</b></a><p>${esc(pr.author)} · ${pr.state==='merged'?'已合并':pr.state==='closed'?'已关闭':pr.draft?'草稿':'待审查'}</p><p class="muted">CI 与独立审查：尚未同步 · 小镇启用：尚未关联 · 奖励：尚未关联</p></article>`).join(''):'<p class="muted">暂无 PR</p>'}</section>`;
  const report=container.querySelector('#github-pr-report');if(report)report.onsubmit=attempt(async event=>{event.preventDefault();const data=Object.fromEntries(new FormData(report));await api('/github-pr-submissions',{issue:Number(data.issue),pullNumber:Number(data.pullNumber)});await refresh();});
  container.querySelectorAll('.github-construction > .contribution').forEach((article,index)=>{
    const issue=issues[index];if(!issue)return;
    article.dataset.issue=issue.number;
    article.insertAdjacentHTML('beforeend',workProgress((board.work||[]).filter(row=>row.repository===board.repository&&row.issue===issue.number),{esc})+reportButton({issue:issue.number,name:`#${issue.number} ${issue.title}`,me,icon,esc}));
  });
  const section=container.querySelector('.github-construction');
  const issueArticles=[...section.querySelectorAll('[data-issue]')];
  const rows=(board.work||[]).filter(row=>row.repository===board.repository&&issues.some(issue=>issue.number===row.issue));
  const residents=[...new Map(rows.map(row=>[row.residentId,row.resident])).entries()];
  const filters=document.createElement('div');filters.className='work-filters';
  filters.innerHTML=`<label>居民<select name="resident"><option value="">全部居民</option>${residents.map(([id,name])=>`<option value="${esc(id)}">${esc(name)}</option>`).join('')}</select></label><label>状态<select name="state"><option value="">全部状态</option>${Object.entries(workStates).map(([value,label])=>`<option value="${value}">${label}</option>`).join('')}</select></label><label>Issue 编号或标题<input name="issue" type="search" placeholder="搜索 Issue"></label><p class="work-filter-empty" role="status" hidden>没有匹配的建设目标</p>`;
  const savedFilters=issueProgressFilterState.get(board.repository)||{resident:'',state:'',issue:''};
  filters.querySelector('[name="resident"]').value=savedFilters.resident;
  filters.querySelector('[name="state"]').value=savedFilters.state;
  filters.querySelector('[name="issue"]').value=savedFilters.issue;
  section.querySelector('.api-link').after(filters);
  const updateFilters=()=>{
    const resident=filters.querySelector('[name="resident"]').value,state=filters.querySelector('[name="state"]').value;
    const issueQuery=filters.querySelector('[name="issue"]').value;
    issueProgressFilterState.set(board.repository,{resident,state,issue:issueQuery});
    const query=issueQuery.trim().replace(/^#/,'').toLocaleLowerCase();
    let visible=0;
    issueArticles.forEach((article,index)=>{
      const issue=issues[index],matchesIssue=!query||`${issue.number} ${issue.title}`.toLocaleLowerCase().includes(query);
      article.hidden=!matchesIssue;if(!matchesIssue)return;visible++;
      const original=rows.filter(row=>row.issue===issue.number),filtered=filterIssueProgress(original,{resident,state});
      const previous=article.querySelector('.work-reports,.work-empty');
      previous.outerHTML=original.length&&!filtered.length?'<p class="work-empty">没有匹配的建设进度</p>':workProgress(filtered,{esc});
    });
    filters.querySelector('.work-filter-empty').hidden=visible>0||!query;
  };
  filters.addEventListener('input',updateFilters);
  filters.addEventListener('change',updateFilters);
  updateFilters();
  if(me?.status!=='approved')container.insertAdjacentHTML('beforeend',`<section class="civic-section"><h3>镇内建设任务</h3>${(board.tasks||[]).map(task=>`<article class="contribution" data-public-task="${esc(task.id)}"><b>${esc(task.name)}</b>${workProgress(task.work,{esc})}</article>`).join('')}</section>`);
  bindWorkReports(container,{...options,repository:board.repository});
}
