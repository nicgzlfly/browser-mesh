// M5 e2e: 设置三层 + 回滚 / 站点权限 / 企业策略只导出不写系统 / 白名单文件 / 剪贴板 / 整屏截图
// 用法: e2e/isolated.sh e2e/m5.mjs(测试 daemon 自动确认; 只动测试实例和本脚本拉起的专用 profile)
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { CTL_SOCK, HOME } from '../packages/daemon/config.mjs';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, failN = 0;
const expect = (label, cond, detail = '') => { cond ? pass++ : failN++; console.log(`  ${cond ? '✔' : '✘'} ${label}${detail ? ` · ${detail}` : ''}`); };
const code = (r) => (r.ok ? 'OK' : r.error.code);
const txt = (r) => (r.ok ? r.result.text : `[${r.error.code}] ${r.error.message}`);

function session() {
  const c = net.connect(CTL_SOCK); let b = '', seq = 0; const w = new Map();
  c.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); w.get(m.id)?.(m); w.delete(m.id); } });
  const req = (o) => new Promise((r) => { const id = ++seq; w.set(id, r); c.write(JSON.stringify({ ...o, id }) + '\n'); });
  return { req, tool: (name, args = {}, controller = 'e2e-m5') => req({ op: 'tool', name, args, controller }), close: () => new Promise((r) => { c.on('close', r); c.end(); }) };
}
const S = session();
const BR = { browser: 'profile:.dev-profile' };
const get = async (key, extra = {}) => txt(await S.tool('settings_get', { key, ...BR, ...extra }));

let serve = null;
if (!(await fetch('http://127.0.0.1:47899/form.html').then((r) => r.ok, () => false))) { serve = spawn(process.execPath, ['e2e/serve.mjs'], { cwd: REPO, stdio: 'ignore' }); await sleep(500); }
await S.req({ op: 'resume', by: 'e2e' });
for (const g of (await S.req({ op: 'grants' })).result.grants.filter((g) => g.controller_agent === 'e2e-m5')) await S.req({ op: 'revoke', target: g.grant_id, reason: 'e2e 清理', by: 'e2e' });
await S.req({ op: 'config', key: 'systemDirs', value: '', by: 'e2e' });
await S.req({ op: 'config', key: 'allowClipboard', value: 'false', by: 'e2e' });
fs.rmSync(path.join(HOME, 'policy-staging.json'), { force: true });

console.log('== 0. scope 拦截');
let r = await S.tool('settings_get', { key: 'proxy', ...BR });
expect('没有 settings 授权 → SCOPE_DENIED', code(r) === 'SCOPE_DENIED');
r = await S.tool('system_file_read', { path: '/etc/hosts' });
expect('没有 system 授权 → SCOPE_DENIED', code(r) === 'SCOPE_DENIED');
await S.req({ op: 'grant', by: 'e2e', spec: { controller: 'e2e-m5', scopes: ['settings', 'system', 'browser_admin', 'read', 'act'], validity_type: 'standing', approval: 'pre_approved' } });

console.log('== 1. 第一层 扩展 API: 改 → 读回 → 回滚 → 恢复原状');
const p0 = await get('proxy');
r = await S.tool('settings_set', { key: 'proxy', value: { mode: 'fixed_servers', rules: { singleProxy: { host: '127.0.0.1', port: 9 } } }, ...BR });
const cid = Number(txt(r).match(/变更 #(\d+)/)?.[1]);
expect('proxy 设成固定代理', r.ok && /fixed_servers/.test(txt(r)), txt(r).split('\n')[0]);
expect('读回是新值且由本扩展控制', /fixed_servers.*controlled_by_this_extension/.test(await get('proxy')));
r = await S.tool('settings_rollback', { change_id: cid });
expect('回滚', r.ok, txt(r));
const p1 = await get('proxy');
expect('回滚后与修改前一致(值和控制方)', p1 === p0, `${p0} → ${p1}`);
r = await S.tool('settings_rollback', { change_id: cid });
expect('同一变更不能回滚两次', code(r) === 'BAD_ARGS');

const pw0 = await get('privacy.services.passwordSavingEnabled');
await S.tool('settings_set', { key: 'privacy.services.passwordSavingEnabled', value: false, ...BR });
expect('privacy.services.passwordSavingEnabled 改成 false', /^privacy\.services\.passwordSavingEnabled = false/.test(await get('privacy.services.passwordSavingEnabled')));
await S.tool('settings_rollback', {});
expect('缺省回滚我最近一次 → 恢复', (await get('privacy.services.passwordSavingEnabled')) === pw0, pw0);

const f0 = await get('font.defaultFontSize');
const a1 = await S.tool('settings_set', { key: 'font.defaultFontSize', value: 20, ...BR });
const a2 = await S.tool('settings_set', { key: 'font.defaultFontSize', value: 24, ...BR });
const id1 = Number(txt(a1).match(/#(\d+)/)?.[1]), id2 = Number(txt(a2).match(/#(\d+)/)?.[1]);
r = await S.tool('settings_rollback', { change_id: id1 });
expect('同一项有更晚的修改没回滚 → 先回滚旧的被拒', code(r) === 'BAD_ARGS' && /更晚的修改 #/.test(txt(r)));
await S.tool('settings_rollback', { change_id: id2 });
expect('回滚 #2 后回到 20', /= 20/.test(await get('font.defaultFontSize')));
await S.tool('settings_rollback', { change_id: id1 });
expect('再回滚 #1 后回到原值', (await get('font.defaultFontSize')) === f0, f0);
r = await S.tool('settings_set', { key: 'no.such.key', value: 1, ...BR });
expect('不认识的设置项 → BAD_ARGS', code(r) === 'BAD_ARGS');

console.log('== 2. permission_grant(站点权限)');
const site = 'http://127.0.0.1:47899';
const n0 = await get('content.notifications', { url: `${site}/` });
r = await S.tool('permission_grant', { origin: site, permissions: ['notifications', 'location'], setting: 'allow', ...BR });
expect('授予通知 + 定位', r.ok, txt(r).replace(/\n/g, ' | '));
expect('读回 notifications = allow', /"allow"/.test(await get('content.notifications', { url: `${site}/` })));
await S.tool('tab_new', { url: `${site}/plain.html`, ...BR }); // 有密码框的页面不让执行脚本
r = await S.tool('evaluate', { expression: 'Notification.permission', ...BR });
expect('页面里 Notification.permission = granted', r.ok && /granted/.test(txt(r)), txt(r));
await S.tool('settings_rollback', {}); await S.tool('settings_rollback', {});
expect('两次回滚后 notifications 恢复原值', (await get('content.notifications', { url: `${site}/` })) === n0, n0);

console.log('== 3. 第二层 chrome://settings(仅专用 profile)');
r = await S.tool('settings_get', { key: 'pref.browser.show_home_button', ...BR });
expect('测试实例不是 daemon 拉起的专用 profile → 拒绝并说明', !r.ok && /专用 profile/.test(txt(r)), txt(r).slice(0, 60));
r = await S.tool('browser_launch', { browser: 'dedicated:m5test' });
expect('拉起专用 profile dedicated:m5test', r.ok, txt(r));
const D = { browser: 'dedicated:m5test' };
const h0 = txt(await S.tool('settings_get', { key: 'pref.browser.show_home_button', ...D }));
r = await S.tool('settings_set', { key: 'pref.browser.show_home_button', value: !/true/.test(h0), ...D });
expect('pref.browser.show_home_button 取反', r.ok, txt(r));
const h1 = txt(await S.tool('settings_get', { key: 'pref.browser.show_home_button', ...D }));
expect('读回已变', h1 !== h0, `${h0} → ${h1}`);
await S.tool('settings_rollback', {});
expect('回滚后恢复', txt(await S.tool('settings_get', { key: 'pref.browser.show_home_button', ...D })) === h0);
r = await S.tool('settings_set', { key: 'pref.browser.show_home_button', value: 'not-a-bool', ...D });
expect('类型不对 → 写之前就拒绝', !r.ok && /BOOLEAN/.test(txt(r)), txt(r).slice(0, 70));
expect('专用 Chrome 没被弄崩, 扩展仍连着', /dedicated:m5test.*扩展已连接/.test(txt(await S.tool('browser_status', D))));
const tabsD = txt(await S.tool('tabs_list', D));
expect('设置页用完就关, 不留 chrome://settings tab', !/chrome:\/\/settings/.test(tabsD));
await S.tool('browser_close', D);

console.log('== 4. 第三层 企业策略: 只暂存 + 导出, 不写系统');
const MP = '/Library/Managed Preferences';
const mpBefore = fs.existsSync(MP) ? execFileSync('/bin/ls', ['-la', MP], { encoding: 'utf8' }) : 'absent';
await S.tool('settings_set', { key: 'policy.HomepageLocation', value: 'https://example.com/' });
await S.tool('settings_set', { key: 'policy.URLBlocklist', value: ['example.org'] });
r = await S.tool('settings_set', { key: 'policy.PasswordManagerEnabled', value: false });
expect('写暂存, 返回里说明要人安装', r.ok && /暂存/.test(txt(r)));
const out = path.join(REPO, '.dev-run', 'policy-out');
fs.rmSync(out, { recursive: true, force: true });
execFileSync(process.execPath, ['packages/daemon/cli.mjs', 'policy-export', out], { cwd: REPO, env: process.env });
const files = fs.readdirSync(out).sort();
expect('导出 5 个文件', files.length === 5, files.join(', '));
for (const f of ['com.google.Chrome.plist', 'browser-mesh-chrome.mobileconfig']) {
  let ok = true; try { execFileSync('/usr/bin/plutil', ['-lint', path.join(out, f)]); } catch { ok = false; }
  expect(`${f} 过 plutil -lint`, ok);
}
const back = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(out, 'com.google.Chrome.plist')], { encoding: 'utf8' }));
expect('plist 读回 = 暂存的 3 条策略', isDeepStrictEqual(back, { HomepageLocation: 'https://example.com/', URLBlocklist: ['example.org'], PasswordManagerEnabled: false }), JSON.stringify(back));
await S.tool('settings_rollback', {});
expect('回滚最后一条 → 暂存里删掉(原来没有)', !('PasswordManagerEnabled' in JSON.parse(fs.readFileSync(path.join(HOME, 'policy-staging.json'), 'utf8'))));
const mpAfter = fs.existsSync(MP) ? execFileSync('/bin/ls', ['-la', MP], { encoding: 'utf8' }) : 'absent';
expect('/Library/Managed Preferences 没被动过', mpBefore === mpAfter);

console.log('== 5. 白名单文件');
const dir = path.join(REPO, '.dev-run', 'm5-files');
fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
r = await S.tool('system_file_write', { path: path.join(dir, 'a.txt'), content: 'x' });
expect('默认没开放目录 → NOT_ALLOWED', code(r) === 'NOT_ALLOWED');
r = await S.req({ op: 'config', key: 'systemDirs', value: dir, by: 'e2e' });
expect('开放目录(走确认门)', r.ok);
expect('确认门留了审计', (await S.req({ op: 'audit', limit: 5 })).result.some((x) => x.tool === 'confirm' && /开放本机目录/.test(x.result)));
r = await S.tool('system_file_write', { path: path.join(dir, 'a.txt'), content: '你好 m5' });
expect('写入', r.ok, txt(r));
r = await S.tool('system_file_read', { path: path.join(dir, 'a.txt') });
expect('读回一致', txt(r) === '你好 m5');
r = await S.tool('system_file_read', { path: `${dir}/../../package.json` });
expect('.. 逃逸 → NOT_ALLOWED', code(r) === 'NOT_ALLOWED');
fs.symlinkSync(path.join(REPO, 'package.json'), path.join(dir, 'link'));
r = await S.tool('system_file_read', { path: path.join(dir, 'link') });
expect('符号链接指向外面 → NOT_ALLOWED', code(r) === 'NOT_ALLOWED');
const aud = (await S.req({ op: 'audit', limit: 10 })).result.find((x) => x.tool === 'system_file_write' && x.ok);
expect('审计里写入内容只记长度', aud && /"content":"<5 字符>"/.test(aud.args), aud?.args);

console.log('== 6. 剪贴板(测试 daemon 用私有 pasteboard, 不碰你的剪贴板)');
const changeCount = () => execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', "ObjC.import('AppKit'); $.NSPasteboard.generalPasteboard.changeCount"], { encoding: 'utf8' }).trim();
const cc0 = changeCount();
r = await S.tool('system_clipboard', { action: 'read' });
expect('默认关闭 → NOT_ALLOWED', code(r) === 'NOT_ALLOWED');
await S.req({ op: 'config', key: 'allowClipboard', value: 'true', by: 'e2e' });
await S.tool('system_clipboard', { action: 'write', text: 'bm-m5 剪贴板 ✓' });
r = await S.tool('system_clipboard', { action: 'read' });
expect('写入后读回(含中文)', txt(r) === 'bm-m5 剪贴板 ✓', txt(r));
expect('系统通用剪贴板没被动过(changeCount 不变)', changeCount() === cc0, `changeCount ${cc0}`);
await S.req({ op: 'config', key: 'allowClipboard', value: 'false', by: 'e2e' });

console.log('== 7. 整屏截图');
process.env.BM_TEST_NO_SCREEN = '1';
const SYS = await import('../packages/daemon/system.mjs');
const e = await SYS.screenshot().then(() => null, (x) => x);
expect('没授权时: NO_PERMISSION + 告诉用户去哪开, 不申请授权', e?.code === 'NO_PERMISSION' && /屏幕与系统录音/.test(e.message) && !/CGRequestScreenCaptureAccess\(/.test(fs.readFileSync(path.join(REPO, 'packages/daemon/system.mjs'), 'utf8').replace(/\/\/.*$/gm, '')));
// 真截图会拍下当时屏幕上的一切, 默认跳过; 显式设 BM_E2E_TOUCH_USER_DATA=1 才跑
if (process.env.BM_E2E_TOUCH_USER_DATA === '1') {
  r = await S.tool('system_screenshot', {});
  const png = r.ok && Buffer.from(r.result.image?.data || '', 'base64');
  expect('有屏幕录制授权 → PNG', r.ok ? png.subarray(1, 4).toString() === 'PNG' : code(r) === 'NO_PERMISSION', r.ok ? `${png.length} 字节` : txt(r).slice(0, 40));
  expect('截图临时文件已删', !fs.readdirSync(path.join(HOME, 'run')).some((f) => f.startsWith('shot-')));
} else console.log('  - 真截图已跳过(需人工授权: BM_E2E_TOUCH_USER_DATA=1)');

console.log(`\n结果: ${pass} 通过, ${failN} 失败`);
await S.req({ op: 'config', key: 'systemDirs', value: '', by: 'e2e' });
for (const g of (await S.req({ op: 'grants' })).result.grants.filter((g) => g.controller_agent === 'e2e-m5')) await S.req({ op: 'revoke', target: g.grant_id, reason: 'e2e 结束', by: 'e2e' });
await S.close(); serve?.kill();
process.exit(failN ? 1 : 0);
