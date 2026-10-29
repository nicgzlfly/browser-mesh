// FedCM e2e 用的假身份提供方(localhost:47898, 与测试页 127.0.0.1:47899 不同站), 只在本机; 账号 a1 测试甲 / a2 测试乙
import http from 'node:http';
const IDP = 'http://localhost:47898';
const json = (s, o, h = {}) => { s.writeHead(200, { 'content-type': 'application/json', ...h }); s.end(JSON.stringify(o)); };
http.createServer((q, s) => {
  const u = new URL(q.url, IDP); const cookie = q.headers.cookie || '';

  if (u.pathname === '/.well-known/web-identity') return json(s, { provider_urls: [`${IDP}/fedcm.json`] });
  if (u.pathname === '/fedcm.json') return json(s, { accounts_endpoint: '/accounts', client_metadata_endpoint: '/meta', id_assertion_endpoint: '/assert', login_url: '/login' });
  if (u.pathname === '/login') { s.writeHead(200, { 'set-cookie': 'idp=1; Path=/; SameSite=None; Secure', 'set-login': 'logged-in', 'content-type': 'text/html' }); return s.end('<title>IdP 已登录</title>IdP 已登录'); }
  if (u.pathname === '/accounts') return json(s, cookie.includes('idp=1') ? { accounts: [{ id: 'a1', name: '测试甲', email: 'jia@example.test', given_name: '甲' }, { id: 'a2', name: '测试乙', email: 'yi@example.test', given_name: '乙' }] } : { accounts: [] });
  if (u.pathname === '/meta') return json(s, {});
  if (u.pathname === '/assert') { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => json(s, { token: `token-for-${new URLSearchParams(b).get('account_id')}` }, { 'access-control-allow-origin': q.headers.origin, 'access-control-allow-credentials': 'true' })); return; }
  s.writeHead(404); s.end();
}).listen(47898, 'localhost');
