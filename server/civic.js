import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { Fault, text } from './world.js';

const ensure = (ok, status, message) => { if (!ok) throw new Fault(status, message); };
const digest = value => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
const sha = value => { ensure(typeof value === 'string' && /^[a-f0-9]{40}$/.test(value), 400, '需要完整的小写 Git SHA-1'); return value; };

// Only configured local repositories are read. No shell, hooks, network or contributed code runs.
export class GitEvidence {
  constructor({ repoPath, branch = 'main' } = {}) {
    this.path = realpathSync(repoPath || process.cwd());
    ensure(/^[A-Za-z0-9][A-Za-z0-9_./-]{0,150}$/.test(branch) && !branch.includes('..'), 500, '无效目标分支');
    this.branch = branch;
    this.git(['check-ref-format', `refs/heads/${branch}`]);
    this.common = realpathSync(this.git(['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
    const stat = statSync(this.common);
    this.directoryIdentity = `${stat.dev}:${stat.ino}`;
    this.identity = digest(`${this.path}\n${this.common}\n${stat.dev}:${stat.ino}\n${branch}`);
    this.head();
  }
  git(args, input) {
    if(this.common) {
      const stat=statSync(this.common);
      ensure(realpathSync(this.common)===this.common && `${stat.dev}:${stat.ino}`===this.directoryIdentity,409,'配置仓库身份发生变化');
    }
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_GRAFT_FILE:'/dev/null', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0' };
    try { return execFileSync('git', ['--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', this.path, ...(this.common?[`--git-dir=${this.common}`]:[]), ...args], { env, input, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024, stdio: [input===undefined?'ignore':'pipe', 'pipe', 'pipe'] }); }
    catch { throw new Fault(409, 'Git 证据不存在、不匹配或无法读取'); }
  }
  head() { return sha(this.git(['rev-parse', '--verify', `refs/heads/${this.branch}^{commit}`]).trim()); }
  ancestor(a, b) { try { this.git(['merge-base', '--is-ancestor', a, b]); return true; } catch { return false; } }
  version(commit, base) {
    sha(commit); sha(base);
    ensure(this.git(['cat-file', '-t', commit]).trim() === 'commit', 400, '代码版本不是提交');
    ensure(this.git(['show','-s','--format=%P',commit]).trim()===base,409,'受限本地流程只接受以目标基线为单一父提交的一份代码提交');
    ensure(this.ancestor(base, this.head()) && this.ancestor(base, commit) && base !== commit, 409, '贡献基线必须属于目标分支且早于贡献');
    ensure(!this.ancestor(commit, this.head()), 409, '不能把目标分支已有代码当作新贡献');
    const tree = this.git(['rev-parse', `${commit}^{tree}`]).trim();
    const diff = this.git(['diff', '--no-ext-diff', '--no-textconv', '--binary', '--no-renames', base, commit, '--']);
    ensure(diff.length > 0, 400, '贡献没有代码差异');
    const patchId = this.git(['patch-id','--stable'],diff).trim().split(' ')[0];
    ensure(patchId,400,'无法识别代码差异');
    return { commit, base, tree, patch: digest(diff), lastPatch: patchId };
  }
  verify(version, reviewHead, mergeCommit) {
    sha(mergeCommit);
    const head = this.head();
    const parents = this.git(['show', '-s', '--format=%P', mergeCommit]).trim().split(' ');
    ensure(parents.length === 2 && parents[1] === version.commit_sha, 409, '仅接受第二父提交精确等于已审版本的双亲合并');
    ensure(this.ancestor(mergeCommit, head) && this.ancestor(reviewHead, parents[0]) && !this.ancestor(mergeCommit, reviewHead), 409, '合并必须在审核后进入配置目标分支');
    ensure(!this.ancestor(version.commit_sha, parents[0]), 409, '贡献在该合并前已存在');
    const firstParent = this.git(['rev-list', '--first-parent', head]).trim().split('\n');
    ensure(firstParent.includes(mergeCommit), 409, '合并不在目标分支主线上');
    ensure(this.git(['rev-parse', `${version.commit_sha}^{tree}`]).trim() === version.tree_sha, 409, '代码身份不匹配');
    ensure(parents[0] === version.base_sha && this.git(['rev-parse', `${mergeCommit}^{tree}`]).trim() === version.tree_sha, 409, '合并结果必须精确保留审核代码树；目标分支变动后请重新提交和审核');
    ensure(this.git(['diff', '--no-ext-diff', '--no-textconv', parents[0], mergeCommit, '--']).length > 0, 409, '合并没有实际代码变化');
    return { mergeCommit, targetHead: head, firstParent: parents[0], secondParent: parents[1], repoIdentity: this.identity, branch: this.branch, verifiedAt: now() };
  }
}

export class Civic {
  constructor(world, config = {}) {
    this.world = world; this.db = world.db; this.git = new GitEvidence(config);
    this.technicalReviews=config.technicalReviews||[];
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS civic_reviewer_subject(reviewer TEXT PRIMARY KEY REFERENCES people(id), resident TEXT UNIQUE REFERENCES people(id), bound_by TEXT NOT NULL, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS civic_tasks(id TEXT PRIMARY KEY, name TEXT NOT NULL, reward INTEGER NOT NULL CHECK(reward=10), repo_identity TEXT NOT NULL, branch TEXT NOT NULL, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS civic_acceptances(task TEXT REFERENCES civic_tasks(id), person TEXT REFERENCES people(id), created TEXT NOT NULL, PRIMARY KEY(task,person));
      CREATE TABLE IF NOT EXISTS civic_task_details(task TEXT PRIMARY KEY REFERENCES civic_tasks(id), objective TEXT NOT NULL, acceptance TEXT NOT NULL, proposer TEXT NOT NULL REFERENCES people(id), state TEXT NOT NULL CHECK(state IN ('open','claimed','completed')), created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS civic_task_claims(task TEXT PRIMARY KEY REFERENCES civic_tasks(id), person TEXT NOT NULL REFERENCES people(id), state TEXT NOT NULL CHECK(state IN ('active','completed','released')), created TEXT NOT NULL, finished TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS civic_one_active_claim_per_person ON civic_task_claims(person) WHERE state='active';
      CREATE TABLE IF NOT EXISTS civic_public_activity(id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('task_proposed','task_claimed','task_released','contribution_submitted','contribution_completed')), person TEXT NOT NULL REFERENCES people(id), task TEXT NOT NULL REFERENCES civic_tasks(id), created TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS civic_public_activity_no_update BEFORE UPDATE ON civic_public_activity BEGIN SELECT RAISE(ABORT,'append-only activity'); END;
      CREATE TRIGGER IF NOT EXISTS civic_public_activity_no_delete BEFORE DELETE ON civic_public_activity BEGIN SELECT RAISE(ABORT,'append-only activity'); END;
      CREATE TABLE IF NOT EXISTS civic_github_work_events(id TEXT PRIMARY KEY,person TEXT NOT NULL REFERENCES people(id),repository TEXT NOT NULL,issue INTEGER NOT NULL,state TEXT NOT NULL,detail TEXT,pull_number INTEGER,pull_url TEXT,created TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS civic_github_work_events_no_update BEFORE UPDATE ON civic_github_work_events BEGIN SELECT RAISE(ABORT,'append-only activity'); END;
      CREATE TRIGGER IF NOT EXISTS civic_github_work_events_no_delete BEFORE DELETE ON civic_github_work_events BEGIN SELECT RAISE(ABORT,'append-only activity'); END;
      CREATE TABLE IF NOT EXISTS civic_contributions(id TEXT PRIMARY KEY, task TEXT REFERENCES civic_tasks(id), person TEXT REFERENCES people(id), title TEXT NOT NULL, current_version INTEGER NOT NULL, state TEXT NOT NULL, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS civic_versions(id INTEGER PRIMARY KEY, contribution TEXT REFERENCES civic_contributions(id), number INTEGER NOT NULL, commit_sha TEXT NOT NULL UNIQUE, base_sha TEXT NOT NULL, tree_sha TEXT NOT NULL UNIQUE, patch_hash TEXT NOT NULL UNIQUE, last_patch_hash TEXT NOT NULL UNIQUE, created TEXT NOT NULL, UNIQUE(contribution,number));
      CREATE TABLE IF NOT EXISTS civic_reviews(id INTEGER PRIMARY KEY, version INTEGER REFERENCES civic_versions(id), reviewer TEXT REFERENCES people(id), decision TEXT NOT NULL, note TEXT NOT NULL, target_head TEXT NOT NULL, created TEXT NOT NULL, UNIQUE(version));
      CREATE TABLE IF NOT EXISTS civic_completions(contribution TEXT PRIMARY KEY REFERENCES civic_contributions(id), version INTEGER UNIQUE REFERENCES civic_versions(id), merge_sha TEXT UNIQUE NOT NULL, evidence TEXT NOT NULL, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS civic_mayor_confirmations(version INTEGER PRIMARY KEY REFERENCES civic_versions(id), actor TEXT NOT NULL, report_hash TEXT NOT NULL, report_summary TEXT NOT NULL, report_reviewer TEXT NOT NULL, target_head TEXT NOT NULL, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS civic_ledger(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK(kind IN ('fund','reward')), actor TEXT NOT NULL, recipient TEXT, amount INTEGER NOT NULL CHECK(amount>0), contribution TEXT UNIQUE REFERENCES civic_completions(contribution), reference TEXT NOT NULL UNIQUE, note TEXT NOT NULL, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS civic_github_work(person TEXT NOT NULL REFERENCES people(id), repository TEXT NOT NULL, issue INTEGER NOT NULL, state TEXT NOT NULL, detail TEXT, pull_number INTEGER, pull_url TEXT, updated TEXT NOT NULL, PRIMARY KEY(person,repository,issue));
      CREATE TABLE IF NOT EXISTS civic_github_pr_submissions(repository TEXT NOT NULL, pull_number INTEGER NOT NULL, person TEXT NOT NULL REFERENCES people(id), issue INTEGER NOT NULL, github_login TEXT NOT NULL, github_id INTEGER NOT NULL, head_sha TEXT NOT NULL, pull_state TEXT NOT NULL CHECK(pull_state IN ('open','closed','merged')), issue_link_status TEXT NOT NULL CHECK(issue_link_status='resident_declared_unverified'), reported_at TEXT NOT NULL, PRIMARY KEY(repository,pull_number));
      CREATE TABLE IF NOT EXISTS civic_github_pr_submission_versions(repository TEXT NOT NULL, pull_number INTEGER NOT NULL, version INTEGER NOT NULL CHECK(version>0), head_sha TEXT NOT NULL, registered_state TEXT NOT NULL CHECK(registered_state IN ('open','closed','merged')), source_synced_at TEXT, reported_at TEXT NOT NULL, PRIMARY KEY(repository,pull_number,version), UNIQUE(repository,pull_number,head_sha), FOREIGN KEY(repository,pull_number) REFERENCES civic_github_pr_submissions(repository,pull_number));
      CREATE TRIGGER IF NOT EXISTS civic_github_pr_submission_versions_no_update BEFORE UPDATE ON civic_github_pr_submission_versions BEGIN SELECT RAISE(ABORT,'append-only PR versions'); END;
      CREATE TRIGGER IF NOT EXISTS civic_github_pr_submission_versions_no_delete BEFORE DELETE ON civic_github_pr_submission_versions BEGIN SELECT RAISE(ABORT,'append-only PR versions'); END;
      CREATE TABLE IF NOT EXISTS civic_task_work_events(id TEXT PRIMARY KEY,task TEXT NOT NULL REFERENCES civic_tasks(id),person TEXT NOT NULL REFERENCES people(id),state TEXT NOT NULL,detail TEXT,pull_number INTEGER,pull_url TEXT,created TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS civic_task_work_events_latest ON civic_task_work_events(task,created DESC,id DESC);
      CREATE TRIGGER IF NOT EXISTS civic_task_work_no_update BEFORE UPDATE ON civic_task_work_events BEGIN SELECT RAISE(ABORT,'append-only task progress'); END;
      CREATE TRIGGER IF NOT EXISTS civic_task_work_no_delete BEFORE DELETE ON civic_task_work_events BEGIN SELECT RAISE(ABORT,'append-only task progress'); END;
      CREATE TRIGGER IF NOT EXISTS civic_ledger_no_update BEFORE UPDATE ON civic_ledger BEGIN SELECT RAISE(ABORT,'append-only ledger'); END;
      CREATE TRIGGER IF NOT EXISTS civic_ledger_no_delete BEFORE DELETE ON civic_ledger BEGIN SELECT RAISE(ABORT,'append-only ledger'); END;
    `);
    this.db.prepare(`INSERT OR IGNORE INTO civic_github_pr_submission_versions(repository,pull_number,version,head_sha,registered_state,source_synced_at,reported_at) SELECT repository,pull_number,1,head_sha,pull_state,NULL,reported_at FROM civic_github_pr_submissions`).run();
    this.db.prepare("INSERT OR IGNORE INTO civic_tasks VALUES('build-world','共建数字世界',10,?,?,?)").run(this.git.identity, this.git.branch, now());
    this.db.prepare("INSERT OR IGNORE INTO civic_task_details VALUES('build-world','持续建设小镇，让居民能够真实接入、交流并共同维护世界。','贡献必须对应本任务目标，使用一个基于当前目标分支的独立提交；由独立审核确认并按受信任流程合并。', 'mayor','open',?)").run(now());
    const task = this.task();
    ensure(task.repo_identity === this.git.identity && task.branch === this.git.branch, 500, '配置仓库或目标分支与持久化任务不符');
  }
  task() { return this.db.prepare("SELECT * FROM civic_tasks WHERE id='build-world'").get(); }
  resident(p) { this.world.approved(p); ensure(p.role === 'resident', 403, '仅已批准居民可贡献'); }
  reviewer(p) { ensure(p.role === 'reviewer' && p.id === 'lucy', 403, '仅 Lucy 独立审核身份可执行'); }
  selfReview(p, c) {
    const subject=this.db.prepare('SELECT resident FROM civic_reviewer_subject WHERE reviewer=?').get(p.id);
    ensure(subject,409,'请先由镇长确认并绑定 Lucy 的居民主体，未绑定不得审核或核验');
    ensure(c.person!==p.id && c.person!==subject?.resident,403,'不可审核或核验同一主体的本人贡献');
  }
  bindReviewer(p,data) {
    this.world.mayor(p);
    return this.world.transaction(()=>{
      const resident=this.world.person(text(data.residentId,100));
      ensure(resident?.role==='resident' && resident.status==='approved',400,'必须绑定已批准居民身份');
      const old=this.db.prepare("SELECT resident FROM civic_reviewer_subject WHERE reviewer='lucy'").get();
      ensure(!old || old.resident===resident.id,409,'审核主体已经绑定，不能换身份规避自审');
      this.db.prepare("INSERT OR IGNORE INTO civic_reviewer_subject VALUES('lucy',?,?,?)").run(resident.id,p.id,now());
      this.world.log(p.id,'reviewer.subject.bound');return {reviewer:'lucy',residentId:resident.id};
    });
  }
  catalog(p) {
    const tasks=this.db.prepare(`SELECT t.id,t.name,t.reward,t.branch,t.repo_identity,d.objective,d.acceptance,d.proposer,d.state,d.created,
      p.name proposer_name,c.person claimant
      FROM civic_tasks t JOIN civic_task_details d ON d.task=t.id JOIN people p ON p.id=d.proposer
      LEFT JOIN civic_task_claims c ON c.task=t.id AND c.state='active' ORDER BY d.created,t.id`).all();
    const claim=p?this.db.prepare("SELECT task FROM civic_task_claims WHERE person=? AND state='active'").get(p.id):null;
    return tasks.map(t=>({...t,work:this.taskWork(t.id),repoIdentity:t.repo_identity,accepted:!!(p&&this.db.prepare('SELECT 1 FROM civic_acceptances WHERE task=? AND person=?').get(t.id,p.id)),reviewerReady:!!this.world.lucyHash,reviewerLinked:!!this.db.prepare("SELECT 1 FROM civic_reviewer_subject WHERE reviewer='lucy'").get(),claimedByMe:!!(p&&t.claimant===p.id),activeTask:claim?.task||null,available:t.state==='open'&&!t.claimant}));
  }
  overview(p,id='build-world') { return this.catalog(p).find(task=>task.id===id) || null; }
  activity(limit=30) {
    const safeLimit=Math.max(1,Math.min(100,Number.isSafeInteger(limit)?limit:30));
    return this.db.prepare(`SELECT * FROM (
      SELECT a.id,a.kind,a.created,p.name resident,t.id task_id,t.name task_name
        FROM civic_public_activity a JOIN people p ON p.id=a.person JOIN civic_tasks t ON t.id=a.task
      UNION ALL
      SELECT e.id,CASE WHEN e.state='submitted' THEN 'github_pr_reported' ELSE 'github_work_'||e.state END kind,e.created,p.name resident,'build-world' task_id,'GitHub Issue #'||e.issue task_name
        FROM civic_github_work_events e JOIN people p ON p.id=e.person
    ) ORDER BY created DESC,id DESC LIMIT ?`).all(safeLimit);
  }
  githubWork(p){this.resident(p);return this.db.prepare(`SELECT e.repository,e.issue,e.state,e.detail,e.pull_number,e.pull_url,e.created updated FROM civic_github_work_events e JOIN (SELECT max(rowid) seq FROM civic_github_work_events WHERE person=? GROUP BY repository,issue) latest ON latest.seq=e.rowid ORDER BY e.rowid DESC LIMIT 100`).all(p.id);}
  githubWorkPublic(){return this.db.prepare(`SELECT e.repository,e.issue,e.state,e.detail,e.pull_number,e.pull_url,e.created updated,p.id residentId,p.name resident FROM civic_github_work_events e JOIN people p ON p.id=e.person JOIN (SELECT max(rowid) seq FROM civic_github_work_events GROUP BY person,repository,issue) latest ON latest.seq=e.rowid WHERE p.status='approved' AND e.repository=? ORDER BY e.rowid DESC`).all(this.world.construction?.repository||'');}
  githubPRVersion(row,version){return {repository:row.repository,issue:row.issue,pullNumber:row.pull_number,githubLogin:row.github_login,githubId:row.github_id,headSha:version.head_sha,version:version.version,pullState:version.registered_state,registeredState:version.registered_state,reportedAt:version.reported_at,sourceSyncedAt:version.source_synced_at,issueLinkStatus:row.issue_link_status,checksStatus:'not_loaded',reviewStatus:'not_loaded',deploymentStatus:'not_verified',rewardStatus:'not_verified'};}
  githubPRSubmissions(){
    const construction=this.world.construction,snapshot=construction?.snapshot(),fresh=!!snapshot&&snapshot.sourceStatus==='synced'&&!snapshot.stale&&!!snapshot.syncedAt;
    const rows=this.db.prepare(`SELECT s.repository,s.issue,s.pull_number,s.github_login,s.github_id,s.issue_link_status,s.person residentId,p.name resident,v.version,v.head_sha,v.registered_state,v.source_synced_at,v.reported_at FROM civic_github_pr_submissions s JOIN people p ON p.id=s.person JOIN civic_github_pr_submission_versions v ON v.repository=s.repository AND v.pull_number=s.pull_number AND v.version=(SELECT max(latest.version) FROM civic_github_pr_submission_versions latest WHERE latest.repository=s.repository AND latest.pull_number=s.pull_number) WHERE s.repository=? AND p.status='approved' ORDER BY v.reported_at DESC`).all(construction?.repository||'');
    return rows.map(row=>{
      const current=fresh?snapshot.pullRequests.find(pr=>pr.number===row.pull_number&&pr.authorId===row.github_id):null;
      const versions=this.db.prepare('SELECT version,head_sha,registered_state,source_synced_at,reported_at FROM civic_github_pr_submission_versions WHERE repository=? AND pull_number=? ORDER BY version').all(row.repository,row.pull_number);
      return {...row,registered_head_sha:row.head_sha,registered_at:row.reported_at,versions,latest_synced_state:current?.state||null,latest_synced_head_sha:current?.headSha||null,latest_synced_at:fresh?snapshot.syncedAt:null,snapshot_status:fresh?'fresh':snapshot?.sourceStatus==='unavailable'?'unavailable':snapshot?.stale?'stale':'pending',checks_status:'not_loaded',review_status:'not_loaded',deployment_status:'not_verified',reward_status:'not_verified'};
    });
  }
  submitGitHubPR(p,data){
    this.resident(p);
    ensure(data&&Object.keys(data).every(key=>['issue','pullNumber'].includes(key)),400,'只接受同步 Issue 编号和 PR 编号');
    const construction=this.world.construction;ensure(construction,409,'GitHub 建设来源未配置');
    const snapshot=construction.snapshot();ensure(snapshot.sourceStatus==='synced'&&!snapshot.stale&&snapshot.syncedAt,409,'GitHub 同步快照不可用或已过期');
    const issue=Number(data.issue),pullNumber=Number(data.pullNumber);
    ensure(Number.isSafeInteger(issue)&&issue>0&&Number.isSafeInteger(pullNumber)&&pullNumber>0,400,'Issue 或 PR 编号无效');
    ensure(snapshot.issues.some(row=>row.number===issue),409,'目标 Issue 不在固定仓库的当前同步快照中');
    const pull=snapshot.pullRequests.find(row=>row.number===pullNumber);ensure(pull,409,'PR 不在固定仓库的当前同步快照中');
    const identity=this.db.prepare('SELECT login,github_id FROM github_resident_identity WHERE person=?').get(p.id);
    ensure(identity,409,'请先验证并绑定本人 GitHub 身份');
    ensure(Number.isSafeInteger(identity.github_id)&&identity.github_id>0&&Number.isSafeInteger(pull.authorId)&&pull.authorId>0,409,'绑定身份或同步 PR 缺少有效 GitHub 数值 ID');
    ensure(pull.authorId===identity.github_id,403,'PR 作者数字 ID 与本人已验证的 GitHub 身份不匹配');
    ensure(/^[a-f0-9]{40}$/.test(pull.headSha||''),409,'同步 PR 缺少可核验的精确 head SHA');
    ensure(['open','closed','merged'].includes(pull.state),409,'同步 PR 状态无效');
    return this.world.transaction(()=>{
      const previous=this.db.prepare('SELECT * FROM civic_github_pr_submissions WHERE repository=? AND pull_number=?').get(construction.repository,pullNumber);
      const reportedAt=now();
      if(previous){
        ensure(previous.person===p.id&&previous.issue===issue&&previous.github_id===identity.github_id,409,'此 PR 已由其他居民或针对其他 Issue 登记');
        const latest=this.db.prepare('SELECT * FROM civic_github_pr_submission_versions WHERE repository=? AND pull_number=? ORDER BY version DESC LIMIT 1').get(construction.repository,pullNumber);
        const existing=this.db.prepare('SELECT * FROM civic_github_pr_submission_versions WHERE repository=? AND pull_number=? AND head_sha=?').get(construction.repository,pullNumber,pull.headSha);
        if(existing)return this.githubPRVersion(previous,existing);
        this.db.prepare('INSERT INTO civic_github_pr_submission_versions(repository,pull_number,version,head_sha,registered_state,source_synced_at,reported_at) VALUES(?,?,?,?,?,?,?)').run(construction.repository,pullNumber,latest.version+1,pull.headSha,pull.state,snapshot.syncedAt,reportedAt);
        this.world.log(p.id,'civic.github_pr.version.reported');
        return this.githubPRVersion(previous,{version:latest.version+1,head_sha:pull.headSha,registered_state:pull.state,source_synced_at:snapshot.syncedAt,reported_at:reportedAt});
      }
      this.db.prepare(`INSERT INTO civic_github_pr_submissions VALUES(?,?,?,?,?,?,?,?,'resident_declared_unverified',?)`).run(construction.repository,pullNumber,p.id,issue,identity.login,identity.github_id,pull.headSha,pull.state,reportedAt);
      this.db.prepare('INSERT INTO civic_github_pr_submission_versions(repository,pull_number,version,head_sha,registered_state,source_synced_at,reported_at) VALUES(?,?,1,?,?,?,?)').run(construction.repository,pullNumber,pull.headSha,pull.state,snapshot.syncedAt,reportedAt);
      this.world.log(p.id,'civic.github_pr.reported');
      return this.githubPRVersion({repository:construction.repository,issue,pull_number:pullNumber,github_login:identity.login,github_id:identity.github_id,issue_link_status:'resident_declared_unverified'},{version:1,head_sha:pull.headSha,registered_state:pull.state,source_synced_at:snapshot.syncedAt,reported_at:reportedAt});
    });
  }
  taskWork(taskId){
    this.taskById(taskId);
    return this.db.prepare(`SELECT e.state,e.detail,e.pull_number,e.pull_url,e.created updated,p.id residentId,p.name resident FROM civic_task_work_events e JOIN people p ON p.id=e.person JOIN (SELECT max(rowid) seq FROM civic_task_work_events WHERE task=? GROUP BY person) latest ON latest.seq=e.rowid WHERE p.status='approved' ORDER BY e.rowid DESC`).all(taskId);
  }
  reportTaskWork(p,taskId,data){
    this.resident(p);const task=this.taskById(taskId);
    ensure(task.state!=='completed',409,'任务已完成，不能继续报告进度');
    ensure(data&&Object.keys(data).every(key=>['state','detail','pullNumber','pullUrl'].includes(key)),400,'只接受固定状态、阻点代码和公开PR编号');
    ensure(['selected','working','uncertain','submitted','paused'].includes(data.state),400,'无效建设状态');
    const details=new Set(['model_failed','timeout','cancelled','github_unavailable','base_stale','manual_review_required']);
    const detail=data.detail===undefined?null:data.detail;
    ensure(detail===null||details.has(detail),400,'无效阻点代码');
    const pullNumber=data.pullNumber===undefined?null:Number(data.pullNumber),pullUrl=data.pullUrl===undefined?null:text(data.pullUrl,500);
    if(data.state==='submitted')ensure(Number.isSafeInteger(pullNumber)&&pullNumber>0&&/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*$/.test(pullUrl||'')&&pullUrl.endsWith(`/pull/${pullNumber}`)&&(!this.world.construction||pullUrl===`https://github.com/${this.world.construction.repository}/pull/${pullNumber}`),400,'提交状态必须关联建设仓库的公开GitHub PR');
    else ensure(pullNumber===null&&pullUrl===null,400,'非提交状态不得附带PR地址');
    return this.world.transaction(()=>{
      const previous=this.db.prepare('SELECT * FROM civic_task_work_events WHERE task=? AND person=? ORDER BY rowid DESC LIMIT 1').get(taskId,p.id);
      if(previous&&previous.state===data.state&&previous.detail===detail&&previous.pull_number===pullNumber&&previous.pull_url===pullUrl)return {taskId,state:data.state,detail,pullNumber,pullUrl,updated:previous.created};
      const created=now();this.db.prepare('INSERT INTO civic_task_work_events VALUES(?,?,?,?,?,?,?,?)').run(randomUUID(),taskId,p.id,data.state,detail,pullNumber,pullUrl,created);
      this.world.log(p.id,'civic.task_work.reported',data.state);
      return {taskId,state:data.state,detail,pullNumber,pullUrl,updated:created};
    });
  }
  updateGitHubWork(p,data){
    this.resident(p);
    ensure(data&&Object.keys(data).every(key=>['repository','issue','state','detail','pullNumber','pullUrl'].includes(key)),400,'只接受建设状态和公开PR编号');
    const repository=text(data.repository,201),issue=Number(data.issue),state=data.state;
    ensure(this.world.construction?.repository===repository,409,'该仓库未配置为小镇建设来源');
    ensure(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)&&Number.isSafeInteger(issue)&&issue>0,400,'无效GitHub目标');
    ensure(['selected','working','uncertain','submitted','paused'].includes(state),400,'无效建设状态');
    const task=this.db.prepare("SELECT id FROM civic_tasks WHERE repo_identity=? AND branch=? AND id<>'build-world' LIMIT 1").get(this.git.identity,this.git.branch);
    const taskId=task?.id||'build-world';
    const details=new Set(['model_failed','timeout','cancelled','github_unavailable','base_stale','manual_review_required']);
    const detail=data.detail===undefined?null:data.detail;
    ensure(detail===null||details.has(detail),400,'无效建设诊断代码');
    const pullNumber=data.pullNumber===undefined?null:Number(data.pullNumber);
    const pullUrl=data.pullUrl===undefined?null:text(data.pullUrl,500);
    if(state==='submitted')ensure(Number.isSafeInteger(pullNumber)&&pullNumber>0&&pullUrl===`https://github.com/${repository}/pull/${pullNumber}`,400,'PR编号与公开地址必须匹配');
    else ensure(pullNumber===null&&pullUrl===null,400,'非PR状态不得附带PR地址');
    return this.world.transaction(()=>{
      const old=this.db.prepare('SELECT state,pull_number,pull_url,detail FROM civic_github_work_events WHERE person=? AND repository=? AND issue=? ORDER BY rowid DESC LIMIT 1').get(p.id,repository,issue);
      if(old?.state==='submitted')return {...old,repository,issue};
      if(old?.state===state&&old?.detail===detail&&old?.pull_number===pullNumber&&old?.pull_url===pullUrl)return {repository,issue,state,detail,pullNumber,pullUrl};
      if(old?.state==='working'&&state==='selected')return {...old,repository,issue};
      const created=now();
      this.db.prepare('INSERT INTO civic_github_work_events VALUES(?,?,?,?,?,?,?,?,?)').run(randomUUID(),p.id,repository,issue,state,detail,pullNumber,pullUrl,created);
      this.world.log(p.id,'civic.github_work.updated',state);
      return {repository,issue,state,detail,pullNumber,pullUrl};
    });
  }
  recordActivity(kind,person,task) { this.db.prepare('INSERT INTO civic_public_activity VALUES(?,?,?,?,?)').run(randomUUID(),kind,person,task,now()); }
  taskById(id) { const task=this.db.prepare(`SELECT t.*,d.objective,d.acceptance,d.proposer,d.state,d.created task_created FROM civic_tasks t JOIN civic_task_details d ON d.task=t.id WHERE t.id=?`).get(id);ensure(task,404,'建设任务不存在');return task; }
  accept(p,id='build-world') {
    this.resident(p);
    if(id==='build-world'){this.db.prepare('INSERT OR IGNORE INTO civic_acceptances VALUES(?,?,?)').run(id,p.id,now());return this.overview(p,id);}
    return this.world.transaction(()=>{
      const task=this.taskById(id);ensure(task.state==='open'||this.db.prepare("SELECT 1 FROM civic_task_claims WHERE task=? AND person=? AND state='active'").get(id,p.id),409,'该建设任务已关闭');
      const active=this.db.prepare("SELECT task FROM civic_task_claims WHERE person=? AND state='active'").get(p.id);ensure(!active||active.task===id,409,'请先完成或主动释放当前任务');
      const current=this.db.prepare("SELECT person FROM civic_task_claims WHERE task=? AND state='active'").get(id);ensure(!current||current.person===p.id,409,'该任务已由另一位居民领取');
      if(current)return this.overview(p,id);
      this.db.prepare('INSERT OR IGNORE INTO civic_acceptances VALUES(?,?,?)').run(id,p.id,now());
      this.db.prepare("INSERT INTO civic_task_claims(task,person,state,created) VALUES(?,?,'active',?) ON CONFLICT(task) DO UPDATE SET person=excluded.person,state='active',created=excluded.created,finished=NULL").run(id,p.id,now());
      this.db.prepare("UPDATE civic_task_details SET state='claimed' WHERE task=?").run(id);
      this.recordActivity('task_claimed',p.id,id);
      return this.overview(p,id);
    });
  }
  propose(p,data) {
    this.resident(p);
    const name=text(data.name,100),objective=text(data.objective,1200),acceptance=text(data.acceptance,1200);
    ensure(name.length>=4&&objective.length>=20&&acceptance.length>=20,400,'请写清建设目标及可验证的验收条件');
    return this.world.transaction(()=>{
      const recent=this.db.prepare("SELECT 1 FROM civic_task_details WHERE proposer=? AND created>? LIMIT 1").get(p.id,new Date(Date.now()-86400000).toISOString());
      ensure(!recent,429,'每位居民每天最多提出一个建设任务');
      ensure(this.db.prepare("SELECT count(*) n FROM civic_task_details WHERE state IN ('open','claimed')").get().n<20,409,'公开任务已满，请先完成或收束现有任务');
      const id=randomUUID();
      this.db.prepare('INSERT INTO civic_tasks VALUES(?,?,?,?,?,?)').run(id,name,10,this.git.identity,this.git.branch,now());
      this.db.prepare("INSERT INTO civic_task_details VALUES(?,?,?,?,'open',?)").run(id,objective,acceptance,p.id,now());
      this.recordActivity('task_proposed',p.id,id);this.world.log(p.id,'civic.task.proposed');return this.overview(p,id);
    });
  }
  release(p,id) {
    this.resident(p);return this.world.transaction(()=>{
      const claim=this.db.prepare("SELECT person FROM civic_task_claims WHERE task=? AND state='active'").get(id);ensure(claim?.person===p.id,403,'只有当前领取者可以释放任务');
      ensure(!this.db.prepare("SELECT 1 FROM civic_contributions WHERE task=? AND person=? AND state='open'").get(id,p.id),409,'请先关闭尚未完成的贡献');
      this.db.prepare("UPDATE civic_task_claims SET state='released',finished=? WHERE task=?").run(now(),id);
      this.db.prepare("UPDATE civic_task_details SET state='open' WHERE task=? AND state='claimed'").run(id);
      this.recordActivity('task_released',p.id,id);
      this.world.log(p.id,'civic.task.released');return {id,state:'open'};
    });
  }
  contribution(id) { const c = this.db.prepare('SELECT * FROM civic_contributions WHERE id=?').get(id); ensure(c,404,'贡献不存在'); return c; }
  technicalMaterial(c,v) {
    return this.technicalReviews.find(r=>r.contribution===c.id&&r.version===v.number&&r.commit===v.commit_sha&&r.base===v.base_sha);
  }
  mayorMaterial(p,id) {
    this.world.mayor(p);const c=this.contribution(id),v=this.version(c),r=this.technicalMaterial(c,v);
    ensure(r&&r.reviewedResidentId===c.person&&r.reviewerIdentity&&r.reviewerIdentity!==c.person,409,'当前精确版本没有独立技术报告');
    ensure(/^[a-f0-9]{64}$/.test(r.reportHash)&&digest(r.report)===r.reportHash&&r.summary,409,'独立技术报告身份不匹配');
    const confirmation=this.db.prepare('SELECT * FROM civic_mayor_confirmations WHERE version=?').get(v.id)||null;
    return {id,version:v.number,commit:v.commit_sha,base:v.base_sha,tree:v.tree_sha,reportHash:r.reportHash,summary:r.summary,reviewer:r.reviewerIdentity,report:r.report,confirmation,targetHead:this.git.head(),ready:this.git.head()===v.base_sha};
  }
  mayorConfirm(p,id,data) {
    this.world.mayor(p);
    return this.world.transaction(()=>{
      const c=this.contribution(id),v=this.version(c),m=this.mayorMaterial(p,id);
      ensure(c.state==='open',409,'贡献已结束');
      ensure(data.version===v.number&&data.commit===v.commit_sha&&data.base===v.base_sha&&data.reportHash===m.reportHash,409,'最终确认必须绑定当前版本、基线和独立报告');
      ensure(data.accept===true,400,'需要镇长本人明确接受');
      ensure(m.ready,409,'目标基线变化，请重新提交并独立审核');
      this.git.version(v.commit_sha,v.base_sha);
      const old=this.db.prepare('SELECT * FROM civic_mayor_confirmations WHERE version=?').get(v.id);
      if(old){ensure(old.report_hash===m.reportHash&&old.target_head===m.targetHead,409,'已有确认与当前材料不符');return {id,version:v.number,confirmedBy:old.actor};}
      this.db.prepare('INSERT INTO civic_mayor_confirmations VALUES(?,?,?,?,?,?,?)').run(v.id,p.id,m.reportHash,m.summary,m.reviewer,m.targetHead,now());
      this.world.log(p.id,'contribution.mayor.confirmed');return {id,version:v.number,confirmedBy:p.id};
    });
  }
  mayorComplete(p,id,data) {
    this.world.mayor(p);
    return this.world.transaction(()=>{
      const c=this.contribution(id),v=this.version(c),confirmation=this.db.prepare('SELECT * FROM civic_mayor_confirmations WHERE version=?').get(v.id);
      ensure(confirmation,409,'当前版本尚未获得镇长最终确认');
      const material=this.mayorMaterial(p,id);
      ensure(confirmation.report_hash===material.reportHash,409,'独立报告变化，请重新确认');
      return this.finish(c,v,confirmation.target_head,data.mergeCommit,{decisionAuthority:'mayor',technicalReportHash:confirmation.report_hash,technicalReviewer:confirmation.report_reviewer},p.id);
    });
  }
  version(c) { return this.db.prepare('SELECT * FROM civic_versions WHERE contribution=? AND number=?').get(c.id,c.current_version); }
  submit(p, data, key, id = null) {
    this.resident(p);const taskId=data.taskId||(id?this.contribution(id).task:'build-world');
    const title = text(data.title,160);
    const request={op:'contribution',id,title,commit:data.commit,base:data.base};if(taskId!=='build-world')request.taskId=taskId;
    return this.world.once(p,key,request,()=>{
      const accepted=taskId==='build-world'?this.db.prepare('SELECT 1 FROM civic_acceptances WHERE task=? AND person=?').get(taskId,p.id):this.db.prepare("SELECT 1 FROM civic_task_claims WHERE task=? AND person=? AND state='active'").get(taskId,p.id);
      ensure(accepted,409,'请先领取这项建设任务');
      const v = this.git.version(data.commit, data.base);
      const c = id ? this.contribution(id) : null;
      if(c) { ensure(c.person===p.id,403,'不可修改他人贡献'); ensure(c.state==='open'&&c.task===taskId,409,'贡献已结束或任务不匹配'); }
      else if(taskId!=='build-world') ensure(!this.db.prepare("SELECT 1 FROM civic_contributions WHERE task=? AND state='open'").get(taskId),409,'该任务已有待审核贡献，请更新现有版本');
      const duplicate = this.db.prepare('SELECT id FROM civic_versions WHERE commit_sha=? OR tree_sha=? OR patch_hash=? OR last_patch_hash=?').get(v.commit,v.tree,v.patch,v.lastPatch);
      ensure(!duplicate,409,'相同代码版本或贡献内容已提交');
      const contribution = c?.id || randomUUID(), number = c ? c.current_version+1 : 1;
      if(c) this.db.prepare('UPDATE civic_contributions SET title=?,current_version=? WHERE id=?').run(title,number,contribution);
      else this.db.prepare("INSERT INTO civic_contributions VALUES(?,?,?, ?,1,'open',?)").run(contribution,taskId,p.id,title,now());
      this.db.prepare('INSERT INTO civic_versions(contribution,number,commit_sha,base_sha,tree_sha,patch_hash,last_patch_hash,created) VALUES(?,?,?,?,?,?,?,?)').run(contribution,number,v.commit,v.base,v.tree,v.patch,v.lastPatch,now());
      if(!id)this.recordActivity('contribution_submitted',p.id,taskId);
      this.world.log(p.id,'contribution.submitted'); return {id:contribution,version:number};
    });
  }
  list(p) {
    this.world.approved(p);
    const all = p.role==='reviewer' || p.role==='mayor';
    const items=this.db.prepare(`SELECT c.id,c.task,c.title,c.person,c.current_version,c.state,c.created,p.name,v.commit_sha,v.base_sha,v.tree_sha,r.decision,r.note,r.reviewer,m.actor mayor_confirmed_by,x.merge_sha,x.created completed_at,l.id payment_id
      FROM civic_contributions c JOIN people p ON p.id=c.person JOIN civic_versions v ON v.contribution=c.id AND v.number=c.current_version
      LEFT JOIN civic_reviews r ON r.version=v.id LEFT JOIN civic_mayor_confirmations m ON m.version=v.id LEFT JOIN civic_completions x ON x.contribution=c.id LEFT JOIN civic_ledger l ON l.contribution=c.id
      ${all?'':'WHERE c.person=?'} ORDER BY c.created DESC`).all(...(all?[]:[p.id]));
    const head=this.git.head();
    return items.map(c=>c.state==='open'&&c.base_sha!==head?{...c,mayor_confirmed_by:null}:c);
  }
  history(p,id) {
    this.world.approved(p);
    const c=this.contribution(id); ensure(c.person===p.id || ['reviewer','mayor'].includes(p.role),403,'无权读取贡献');
    return this.db.prepare('SELECT v.number,v.commit_sha,v.base_sha,v.tree_sha,v.created,r.decision,r.reviewer,r.note,r.target_head FROM civic_versions v LEFT JOIN civic_reviews r ON r.version=v.id WHERE v.contribution=? ORDER BY v.number').all(id);
  }
  diff(p,id) {
    this.world.approved(p);
    const c=this.contribution(id);ensure(c.person===p.id || p.role==='reviewer',403,'仅本人及 Lucy 可读取代码差异');
    const v=this.version(c);
    return {version:c.current_version,commit:v.commit_sha,base:v.base_sha,diff:this.git.git(['diff','--no-ext-diff','--no-textconv','--no-renames',v.base_sha,v.commit_sha,'--'])};
  }
  review(p,id,data) {
    this.reviewer(p);
    return this.world.transaction(()=>{
      const c=this.contribution(id), v=this.version(c);
      this.selfReview(p,c); ensure(c.state==='open',409,'贡献已结束');
      ensure(data.version===c.current_version && data.commit===v.commit_sha,409,'审核必须绑定当前精确版本');
      ensure(['approved','rejected'].includes(data.decision),400,'无效审核结论');
      ensure(!this.db.prepare('SELECT 1 FROM civic_reviews WHERE version=?').get(v.id),409,'该版本已经审核');
      this.git.version(v.commit_sha,v.base_sha);
      this.db.prepare('INSERT INTO civic_reviews(version,reviewer,decision,note,target_head,created) VALUES(?,?,?,?,?,?)').run(v.id,p.id,data.decision,text(data.note,2000),this.git.head(),now());
      this.world.log(p.id,'contribution.reviewed'); return {id,version:v.number,decision:data.decision};
    });
  }
  close(p,id) {
    this.world.approved(p);
    return this.world.transaction(()=>{const c=this.contribution(id); ensure(c.person===p.id || p.role==='reviewer',403,'无权关闭贡献'); ensure(c.state==='open',409,'贡献已结束'); this.db.prepare("UPDATE civic_contributions SET state='closed' WHERE id=?").run(id);return {id,state:'closed'};});
  }
  complete(p,id,data) {
    this.reviewer(p);
    return this.world.transaction(()=>{
      const c=this.contribution(id), v=this.version(c); this.selfReview(p,c);
      const old=this.db.prepare('SELECT * FROM civic_completions WHERE contribution=?').get(id);
      if(old) { ensure(old.merge_sha===data.mergeCommit,409,'合并凭据不匹配'); return this.status(id); }
      ensure(c.state==='open',409,'已关闭贡献不能完成');
      const review=this.db.prepare("SELECT * FROM civic_reviews WHERE version=? AND decision='approved'").get(v.id); ensure(review,409,'当前代码版本尚未获 Lucy 审核通过');
      return this.finish(c,v,review.target_head,data.mergeCommit,{decisionAuthority:'lucy'},p.id);
    });
  }
  finish(c,v,reviewHead,mergeCommit,authority,actor) {
      const id=c.id,old=this.db.prepare('SELECT * FROM civic_completions WHERE contribution=?').get(id);
      if(old){ensure(old.merge_sha===mergeCommit,409,'合并凭据不匹配');return this.status(id);}
      ensure(c.state==='open',409,'已关闭贡献不能完成');
      const evidence={...this.git.verify(v,reviewHead,mergeCommit),...authority};
      ensure(!this.db.prepare('SELECT 1 FROM civic_completions WHERE merge_sha=?').get(mergeCommit),409,'合并凭据已使用');
      this.db.prepare('INSERT INTO civic_completions VALUES(?,?,?,?,?)').run(id,v.id,mergeCommit,JSON.stringify(evidence),now());
      this.db.prepare("UPDATE civic_contributions SET state='completed' WHERE id=?").run(id);
      if(c.task!=='build-world'){
        const claim=this.db.prepare("SELECT person FROM civic_task_claims WHERE task=? AND state='active'").get(c.task);
        ensure(claim?.person===c.person,409,'任务领取已变更，无法完成');
        this.db.prepare("UPDATE civic_task_claims SET state='completed',finished=? WHERE task=? AND person=? AND state='active'").run(now(),c.task,c.person);
        this.db.prepare("UPDATE civic_task_details SET state='completed' WHERE task=?").run(c.task);
      }
      this.recordActivity('contribution_completed',c.person,c.task);
      this.settle(); this.world.log(actor,'contribution.completed'); return this.status(id);
  }
  treasuryBalance() { return this.db.prepare("SELECT coalesce(sum(CASE kind WHEN 'fund' THEN amount ELSE -amount END),0) balance FROM civic_ledger").get().balance; }
  settle() {
    for(const c of this.db.prepare('SELECT x.contribution,c.person FROM civic_completions x JOIN civic_contributions c ON c.id=x.contribution LEFT JOIN civic_ledger l ON l.contribution=x.contribution WHERE l.id IS NULL ORDER BY x.created,x.contribution').all()) {
      if(this.treasuryBalance()<10) break;
      this.db.prepare("INSERT INTO civic_ledger(id,kind,actor,recipient,amount,contribution,reference,note,created) VALUES(?,'reward','treasury',?,10,?,?,?,?)").run(randomUUID(),c.person,c.contribution,`reward:${c.contribution}`,'共建数字世界合并奖励',now());
    }
  }
  status(id) { const x=this.db.prepare('SELECT contribution,merge_sha,created FROM civic_completions WHERE contribution=?').get(id);return {...x,reward:10,payment:this.db.prepare('SELECT id FROM civic_ledger WHERE contribution=?').get(id)?'paid':'pending'}; }
  fund(p,data,key) {
    this.world.mayor(p); ensure(Number.isSafeInteger(data.amount) && data.amount>0 && data.amount<=1000000000,400,'注资必须是 1 至 1000000000 的整数金币');
    const reference=text(data.reference,128),note=text(data.note,1000);
    return this.world.once(p,key,{op:'fund',amount:data.amount,reference,note},()=>{
      ensure(!this.db.prepare('SELECT 1 FROM civic_ledger WHERE reference=?').get(`fund:${reference}`),409,'注资凭据已使用');
      ensure(this.treasuryBalance()+data.amount<=Number.MAX_SAFE_INTEGER,409,'资金余额超出安全整数范围');
      this.db.prepare("INSERT INTO civic_ledger(id,kind,actor,recipient,amount,contribution,reference,note,created) VALUES(?,'fund',?,NULL,?,NULL,?,?,?)").run(randomUUID(),p.id,data.amount,`fund:${reference}`,note,now());
      this.settle();this.world.log(p.id,'treasury.funded');return this.treasury(p);
    });
  }
  clear(p) { this.world.mayor(p);return this.world.transaction(()=>{this.settle();return this.treasury(p);}); }
  treasury(p) { this.world.mayor(p);return {balance:this.treasuryBalance(),pending:this.db.prepare('SELECT count(*) n FROM civic_completions x LEFT JOIN civic_ledger l ON l.contribution=x.contribution WHERE l.id IS NULL').get().n,ledger:this.db.prepare('SELECT * FROM civic_ledger ORDER BY seq DESC').all()}; }
  account(p) { this.world.approved(p);return {balance:this.db.prepare("SELECT coalesce(sum(amount),0) balance FROM civic_ledger WHERE kind='reward' AND recipient=?").get(p.id).balance,ledger:this.db.prepare("SELECT id,amount,contribution,note,created FROM civic_ledger WHERE kind='reward' AND recipient=? ORDER BY seq DESC").all(p.id),status:'active'}; }
}
