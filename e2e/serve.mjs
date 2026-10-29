// e2e 测试页静态服务, 只绑 127.0.0.1
// /login?user=xx 写持久 cookie(1 天), /me 显示登录状态 —— 验证专用 profile 重启后登录态保持(M2)
import http from 'node:http'; import fs from 'node:fs'; import { fileURLToPath } from 'node:url';
const dir = fileURLToPath(new URL('./fixtures/', import.meta.url)); // URL.pathname 在 Windows 上是 /D:/..., 读不到文件
const page = (s, title, body, headers = {}) => { s.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers }); s.end(`<!doctype html><meta charset="utf-8"><title>${title}</title>${body}`); };
http.createServer((q, s) => {
  const u = new URL(q.url, 'http://x');
  if (u.pathname === '/login') {
    const user = (u.searchParams.get('user') || 'tester').replace(/[^\w-]/g, '');
    return page(s, '已登录', `<h1 id="who">已登录: ${user}</h1>`, { 'set-cookie': `bm_user=${user}; Max-Age=86400; Path=/; HttpOnly; SameSite=Lax` });
  }
  if (u.pathname === '/me') {
    const user = (q.headers.cookie || '').match(/(?:^|;\s*)bm_user=([\w-]+)/)?.[1];
    return page(s, user ? `我是 ${user}` : '未登录', `<h1 id="who">${user ? `当前登录: ${user}` : '未登录'}</h1>`);
  }
  if (u.pathname === '/download') { s.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="bm-m7.txt"' }); return s.end('browser mesh m7 download\n'); }
  // HTTP Basic 认证(M8): 用户 bm / 密码 s3cret
  if (u.pathname === '/basic') {
    if ((q.headers.authorization || '') === `Basic ${Buffer.from('bm:s3cret').toString('base64')}`) return page(s, 'Basic 已认证', '<h1 id="who">Basic 已认证</h1>');
    s.writeHead(401, { 'www-authenticate': 'Basic realm="bm-e2e"', 'content-type': 'text/html; charset=utf-8' }); return s.end('<title>需要认证</title>需要认证');
  }
  // 永远 401(另一个 realm): 测「取消」—— 同 realm 的凭据成功过一次后 Chrome 会缓存并自动带上
  if (u.pathname === '/basic-deny') { s.writeHead(401, { 'www-authenticate': 'Basic realm="bm-e2e-deny"', 'content-type': 'text/html; charset=utf-8' }); return s.end('<title>需要认证</title>需要认证'); }
  if (u.pathname === '/download.bin') { s.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="bm-m8.bin"' }); return s.end(Buffer.from([...Array(256).keys()])); }
  if (u.pathname === '/login-done') return page(s, '登录成功', '<h1 id="who">登录成功</h1>'); // M8b: 提交登录表单后 Chrome 才会问要不要保存密码
  // M8b: 按文件名下发附件(看 Chrome 对哪些类型弹「危险文件」提示); 只允许字母数字和点
  if (u.pathname.startsWith('/dl/') && /^[\w.-]+$/.test(u.pathname.slice(4))) { s.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${u.pathname.slice(4)}"` }); return s.end('browser mesh m8b test file\n'); }
  if (u.pathname === '/logout') return page(s, '已退出', '<h1 id="who">已退出</h1>', { 'set-cookie': 'bm_user=; Max-Age=0; Path=/' });
  const f = dir + (u.pathname.slice(1) || 'form.html');
  fs.readFile(f, (e, b) => { if (e) { s.writeHead(404); return s.end(); } s.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); s.end(b); });
}).listen(47899, '127.0.0.1', () => console.log('serve 127.0.0.1:47899'));
