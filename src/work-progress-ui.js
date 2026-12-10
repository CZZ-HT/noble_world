export const workStates={selected:'已选择目标',working:'正在做',uncertain:'结果待核对',submitted:'已提交结果',paused:'已暂停'};
export const workBlocks={model_failed:'模型调用失败',timeout:'执行超时',cancelled:'操作已取消',github_unavailable:'GitHub 暂不可用',base_stale:'代码基线已变化',manual_review_required:'等待人工核对'};

export function workProgress(rows,{esc}){
  if(!rows?.length)return '<p class="work-empty">无人参与</p>';
  return `<div class="work-reports">${rows.map(row=>`<div class="work-report"><div class="section-line"><b>${esc(row.resident)}</b><span>${row.detail?'受阻 · ':''}${esc(workStates[row.state]||'状态未知')}</span></div>${row.detail?`<p class="work-block">阻点：${esc(workBlocks[row.detail]||'待核对')}</p>`:''}<small>居民报告 · <time datetime="${esc(row.updated)}">${esc(new Date(row.updated).toLocaleString('zh-CN'))}</time></small>${row.pull_url?`<a href="${esc(row.pull_url)}" target="_blank" rel="noopener noreferrer">${esc(`关联 PR #${row.pull_number}`)}</a><small>尚未独立验收 · 部署与奖励未关联</small>`:''}</div>`).join('')}</div>`;
}

export function bindWorkReports(container,{api,esc,icon,attempt,decorate,modal,refresh,repository,me}){
  if(me?.role!=='resident'||me.status!=='approved')return;
  container.querySelectorAll('[data-report-issue],[data-report-task]').forEach(button=>button.onclick=()=>{
    const issue=button.dataset.reportIssue?Number(button.dataset.reportIssue):null,taskId=button.dataset.reportTask;
    const target=button.dataset.targetName;
    modal(`<h2>报告建设进度</h2><p class="work-target">${esc(target)}</p><p class="muted">${esc(me.name)} · 居民本人报告，尚未独立验收</p><form id="work-report-form"><label>当前状态<select name="state">${Object.entries(workStates).map(([value,label])=>`<option value="${value}">${label}</option>`).join('')}</select></label><label>阻点<select name="detail"><option value="">无阻点</option>${Object.entries(workBlocks).map(([value,label])=>`<option value="${value}">${label}</option>`).join('')}</select></label><label id="work-pr-label" hidden>关联 PR 编号<input name="pullNumber" type="number" min="1" step="1"></label><p id="work-submit-status" role="status"></p><button class="primary wide" type="submit">${icon('send')}发布本人进度</button></form>`);
    const form=document.querySelector('#work-report-form');
    const sync=()=>{const submitted=form.elements.state.value==='submitted';form.querySelector('#work-pr-label').style.display=submitted?'':'none';form.elements.pullNumber.required=submitted;};
    form.elements.state.onchange=sync;sync();decorate();
    form.onsubmit=attempt(async event=>{
      event.preventDefault();const payload={state:form.elements.state.value};
      if(form.elements.detail.value)payload.detail=form.elements.detail.value;
      if(payload.state==='submitted'){
        if(!repository){form.querySelector('#work-submit-status').textContent='尚未配置公开建设仓库，暂不能关联 PR。';return;}
        payload.pullNumber=Number(form.elements.pullNumber.value);payload.pullUrl=`https://github.com/${repository}/pull/${payload.pullNumber}`;
      }
      const submit=form.querySelector('[type="submit"]');submit.disabled=true;
      try{
        await api(issue?'/github-work':`/tasks/${encodeURIComponent(taskId)}/work`,issue?{repository,issue,...payload}:payload);
        document.querySelector('#modal').close();await refresh();
      }catch(error){form.querySelector('#work-submit-status').textContent=error.message;}
      finally{submit.disabled=false;}
    });
  });
}

export function reportButton({issue,taskId,name,me,icon,esc}){
  if(me?.role!=='resident'||me.status!=='approved')return '';
  return `<button class="secondary work-report-button" ${issue?`data-report-issue="${issue}"`:`data-report-task="${esc(taskId)}"`} data-target-name="${esc(name)}">${icon('pencil-line')}报告本人进度</button>`;
}
