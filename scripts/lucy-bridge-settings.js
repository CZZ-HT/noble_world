import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { openSync, closeSync, writeFileSync, fsyncSync, renameSync, mkdirSync, lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CONFIG, RESIDENT, SOURCE, endpoint } from './lucy-bridge-core.js';

export function saveConfiguration(file, body) {
  if (Object.keys(body).sort().join(',') !== 'automationId,automationVerified,cloudReady,endpoint,secret' || body.cloudReady !== true || body.automationVerified !== true || typeof body.automationId !== 'string' || !/^[a-zA-Z0-9:_-]{1,160}$/.test(body.automationId) || typeof body.secret !== 'string' || body.secret.length > 1024) throw new Error('invalid_configuration');
  endpoint(body.endpoint);
  const dir = dirname(file); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077)) throw new Error('protected_directory_required');
  const temp = `${file}.${randomBytes(12).toString('hex')}.tmp`, fd = openSync(temp, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify({ ...body, resident: RESIDENT, source: SOURCE })); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, file); const directory = openSync(dir, 'r'); try { fsyncSync(directory); } finally { closeSync(directory); }
}
export function createSettingsServer({ file = CONFIG, lifetimeMs = 600000 } = {}) {
  const csrf = randomBytes(32).toString('hex');
  let host;
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`)) { res.writeHead(403).end(); return; }
    if (req.url === '/' && req.method === 'GET') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lucy 本机事件设置</title><style>body{font:16px system-ui;margin:32px auto;padding:0 20px;max-width:560px;color:#182722;background:#f8faf9}h1{font-size:24px}label{display:block;margin:20px 0}input[type=text],input[type=password]{box-sizing:border-box;width:100%;padding:10px;border:1px solid #718478;border-radius:4px}button{padding:10px 24px;background:#1a7056;color:white;border:0;border-radius:4px}output{display:block;margin:20px 0}</style><h1>Lucy 本机事件设置</h1><form autocomplete="off"><label>自动化 ID<input name="automationId" type="text" required maxlength="160"></label><label>事件地址<input name="endpoint" type="password" required autocomplete="new-password"></label><label>附加密钥（可空）<input name="secret" type="password" autocomplete="new-password"></label><label><input name="cloudReady" type="checkbox" required> Cloud 已登录</label><label><input name="automationVerified" type="checkbox" required> 唯一自动化及 Lucy 路由已核对</label><button type="submit">保存</button><output role="status"></output></form><script>document.querySelector('form').addEventListener('submit',async e=>{e.preventDefault();const f=e.currentTarget,o=document.querySelector('output');const body={automationId:f.automationId.value,endpoint:f.endpoint.value,secret:f.secret.value,cloudReady:f.cloudReady.checked,automationVerified:f.automationVerified.checked};try{const r=await fetch('/save',{method:'POST',headers:{'Content-Type':'application/json','X-Settings-CSRF':'${csrf}'},body:JSON.stringify(body)});o.textContent=r.ok?'已保存':'保存失败';if(r.ok)f.reset()}catch{o.textContent='保存失败'}});</script></html>`); return;
    }
    if (req.url !== '/save' || req.method !== 'POST') { res.writeHead(404).end(); return; }
    const sent = String(req.headers['x-settings-csrf'] || '');
    const sentBytes = Buffer.from(sent), csrfBytes = Buffer.from(csrf);
    if (req.headers.origin !== `http://${host}` || sentBytes.length !== csrfBytes.length || !timingSafeEqual(sentBytes, csrfBytes) || req.headers['content-type'] !== 'application/json') { res.writeHead(403).end(); return; }
    try {
      let raw = ''; for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > 8192) throw new Error('too_large'); }
      saveConfiguration(file, JSON.parse(raw)); res.writeHead(204).end();
    } catch { res.writeHead(400).end(); }
  });
  let lifetime;
  server.on('listening', () => {
    host = `127.0.0.1:${server.address().port}`;
    lifetime = setTimeout(() => { server.closeAllConnections(); server.close(); }, lifetimeMs);
    lifetime.unref();
  });
  server.on('close', () => clearTimeout(lifetime));
  return server;
}
async function main() {
  const server = createSettingsServer(); server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  console.log(`本机设置 http://127.0.0.1:${server.address().port}/ （10 分钟后关闭；秘密不会回显）`);
  const close = () => { server.closeAllConnections(); server.close(); };
  const timer = setTimeout(close, 600000); timer.unref();
  process.once('SIGINT', close); process.once('SIGTERM', close);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(() => { console.error('本机设置未启动。'); process.exitCode = 1; });
