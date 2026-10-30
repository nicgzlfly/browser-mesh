// M8 e2e: upload_file(内容 / 宿主路径 / 按钮弹框 / 授权与目录限制 / 审计不记内容)
// 用法: e2e/isolated.sh e2e/m8.mjs(要先 node e2e/serve.mjs)
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CTL_SOCK } from '../packages/daemon/config.mjs';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);
// 浏览器级 CDP(dev-chrome 的 pipe.sock): 只用来把测试 Chrome 的下载限定到测试目录, 不碰用户的「下载」文件夹
const pipe = net.connect(path.join(REPO, '.dev-run/pipe.sock'));
let pb = ''; const pw = [];
pipe.on('data', (d) => { pb += d; let i; while ((i = pb.indexOf('\n')) >= 0) { const m = JSON.parse(pb.slice(0, i)); pb = pb.slice(i + 1); pw.shift()?.(m); } });
const cdp = (method, params = {}, sessionId) => new Promise((r) => { pw.push(r); pipe.write(JSON.stringify({ method, params, sessionId }) + '\n'); });

const PAGE = 'http://127.0.0.1:47899/m8.html';
let pass = 0, failN = 0;
const expect = (label, cond, detail = '') => { cond ? pass++ : failN++; console.log(`  ${cond ? '✔' : '✘'} ${label}${detail ? ` · ${detail}` : ''}`); };
const code = (r) => (r?.ok ? 'OK' : r?.error?.code);
const text = (r) => (r?.ok ? r.result.text : `[${r?.error?.code}] ${r?.error?.message}`);
function session() {
  const c = net.connect(CTL_SOCK); let b = '', seq = 0; const w = new Map();
  c.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); if (m.id != null) { w.get(m.id)?.(m); w.delete(m.id); } } });
  const req = (o) => new Promise((r) => { const id = ++seq; w.set(id, r); c.write(JSON.stringify({ ...o, id }) + '\n'); });
  return { req, tool: (name, args, controller = 'e2e-m8') => req({ op: 'tool', name, args, controller }), close: () => c.end() };
}
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const S = session();
await S.req({ op: 'resume', by: 'e2e' });
for (const g of (await S.req({ op: 'grants' })).result.grants.filter((g) => g.controller_agent === 'e2e-m8sys')) await S.req({ op: 'revoke', target: g.grant_id, reason: 'e2e 清理', by: 'e2e' });

const aud0 = (await S.req({ op: 'audit', limit: 1 })).result[0]?.id ?? 0; // 测试库跨次保留, 审计只看本次写入的
let r = await S.tool('tab_new', { url: PAGE });
const tabId = Number(text(r).match(/tab (\d+)/)[1]);
const snap = text(await S.tool('snapshot', { tabId }));
const ref = (re) => snap.split('\n').find((l) => re.test(l))?.match(/ref=(e\d+)/)?.[1];
const [f1, f2, pick, nothing] = [ref(/button "单个"/), ref(/button "多个"/), ref(/button "选择文件/), ref(/button "什么都不做"/)];
// change 里是异步读文件内容, 轮询到要的那一项出现为止
const got = async (key, tab = tabId, who = 'e2e-m8') => {
  for (let i = 0; i < 20; i++) {
    let g = JSON.parse(text(await S.tool('evaluate', { tabId: tab, expression: 'JSON.stringify(window.got)' }, who)).split('\n').at(-1) || '{}');
    if (typeof g === 'string') g = JSON.parse(g); // evaluate 把返回值再 JSON 编码一次
    if (!key || g[key]) return g;
    await new Promise((res) => setTimeout(res, 100));
  }
  return {};
};

console.log('== 1. 内容上传');
r = await S.tool('upload_file', { tabId, ref: f1, files: [{ name: '你好.txt', content_base64: b64('中文内容 ok'), mime: 'text/plain' }] });
let g = await got('f1');
expect('文件框收到文件, 内容 / 名字 / 类型一致, 触发了 change', r.ok && g.f1?.[0]?.name === '你好.txt' && g.f1[0].text === '中文内容 ok' && g.f1[0].type === 'text/plain', text(r).split('\n')[0]);
r = await S.tool('upload_file', { tabId, ref: f2, files: [{ name: 'a.bin', content_base64: Buffer.from([0, 255, 1, 254]).toString('base64') }, { name: 'b.txt', content_base64: b64('b') }] });
g = await got('f2');
expect('multiple 文件框收两个, 二进制字节不坏', r.ok && g.f2?.length === 2 && g.f2[0].size === 4 && g.f2[1].text === 'b');
r = await S.tool('upload_file', { tabId, ref: f1, files: [{ name: 'x', content_base64: b64('1') }, { name: 'y', content_base64: b64('2') }] });
expect('单个文件框放两个 → BAD_ARGS', code(r) === 'BAD_ARGS' && /只能放一个/.test(text(r)), text(r));
r = await S.tool('upload_file', { tabId, ref: f1, files: [{ name: 'x', content_base64: '不是 base64!' }] });
expect('非法 base64 → BAD_ARGS, 不派发', code(r) === 'BAD_ARGS', text(r));

console.log('== 2. 按钮弹文件选择框');
r = await S.tool('upload_file', { tabId, ref: pick, files: [{ name: 'via-button.txt', content_base64: b64('按钮') }] });
g = await got('f3');
expect('点按钮 → 拦下文件选择框, 文件进了隐藏的 input', r.ok && g.f3?.[0]?.text === '按钮' && /文件选择框/.test(text(r)), text(r).split('\n')[0]);
r = await S.tool('upload_file', { tabId, ref: nothing, files: [{ name: 'x', content_base64: b64('1') }] });
expect('点了不会弹框的按钮 → 说清楚, 不挂住', code(r) === 'BAD_ARGS' && /没有弹出文件选择框/.test(text(r)), text(r));

console.log('== 3. 宿主路径: 要 system 授权 + 只限开放目录');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-m8-')), file = path.join(dir, 'host.txt');
fs.writeFileSync(file, '宿主文件');
await S.req({ op: 'config', key: 'systemDirs', value: dir, by: 'e2e' }); // 目录开着: 拦住它的只能是授权检查
r = await S.tool('upload_file', { tabId, ref: f1, files: [{ path: file }] });
expect('目录已开放, 但只有 read+act 的控制方传宿主文件 → 拒绝(要 system 授权)', code(r) === 'SCOPE_DENIED' && /system 授权/.test(text(r)), text(r));
await S.req({ op: 'grant', by: 'e2e', spec: { controller: 'e2e-m8sys', scopes: ['read', 'act', 'system', 'browser_admin', 'settings'], validity_type: 'standing', approval: 'pre_approved' } });
await S.req({ op: 'config', key: 'systemDirs', value: '', by: 'e2e' });
// 另一个控制方: 开自己的 tab(别人 tab 上有写锁)
r = await S.tool('tab_new', { url: `${PAGE}?sys` }, 'e2e-m8sys');
expect('别的控制方正在这个浏览器里干活 → 新 tab 自动开成独立窗口', r.ok && /^\(新窗口\)/.test(text(r)), text(r).split('\n')[0]);
await S.tool('tab_close', { tabId: Number(text(r).match(/tab (\d+)/)[1]) }, 'e2e-m8sys');
// 下面要构造「同一窗口里的后台 tab」: 显式不开新窗口, 原来那个 tab 就被挤到后台
const sysTab = Number(text(await S.tool('tab_new', { url: `${PAGE}?sys`, new_window: false }, 'e2e-m8sys')).match(/tab (\d+)/)[1]);
const sysRef = text(await S.tool('snapshot', { tabId: sysTab }, 'e2e-m8sys')).split('\n').find((l) => /button "单个"/.test(l)).match(/ref=(e\d+)/)[1];
r = await S.tool('upload_file', { tabId: sysTab, ref: sysRef, files: [{ path: file }] }, 'e2e-m8sys');
expect('有 system 授权但目录没开放 → 拒绝', code(r) === 'NOT_ALLOWED' && /没有开放任何目录/.test(text(r)), text(r));
await S.req({ op: 'config', key: 'systemDirs', value: dir, by: 'e2e' });
const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-m8-out-')), 'secret.txt');
fs.writeFileSync(outside, 'outside');
r = await S.tool('upload_file', { tabId: sysTab, ref: sysRef, files: [{ path: outside }] }, 'e2e-m8sys');
expect('开放目录之外的(真实存在的)文件 → 拒绝', code(r) === 'NOT_ALLOWED' && /不在开放目录里/.test(text(r)), text(r));
r = await S.tool('upload_file', { tabId: sysTab, ref: sysRef, files: [{ path: file }] }, 'e2e-m8sys');
g = await got('f1', sysTab, 'e2e-m8sys');
expect('开放目录里的文件 + system 授权 → 上传成功, 文件名取 basename', r.ok && g.f1?.[0]?.name === 'host.txt' && g.f1[0].text === '宿主文件', text(r).split('\n')[0]);

console.log('== 4. HTTP Basic 认证');
let t0 = Date.now();
r = await S.tool('navigate', { tabId, url: 'http://127.0.0.1:47899/basic' });
const navMs = Date.now() - t0;
expect('导航到要认证的页面 → 不干等 15 秒, 立刻提示用 handle_auth(带 realm)', r.ok && /要求 HTTP 认证/.test(text(r)) && /bm-e2e/.test(text(r)) && navMs < 8000, `${navMs}ms · ${text(r).replace(/\n/g, ' ⏎ ')}`);
r = await S.tool('handle_auth', { tabId, username: 'bm', password: 'wrong' });
expect('密码错 → 提示又要求认证了', r.ok && /又要求认证/.test(text(r)), text(r).split('\n').slice(-2).join(' ⏎ '));
r = await S.tool('handle_auth', { tabId, username: 'bm', password: 's3cret' });
expect('给对的凭据 → 进入页面', r.ok && /Basic 已认证/.test(text(r)), text(r).split('\n')[1]);
r = await S.tool('handle_auth', { tabId, username: 'bm', password: 'x' });
expect('没有待处理的认证 → BAD_ARGS', code(r) === 'BAD_ARGS');
r = await S.tool('navigate', { tabId, url: 'http://127.0.0.1:47899/basic-deny' });
r = await S.tool('handle_auth', { tabId, cancel: true });
expect('取消 → 显示 401 页面', r.ok && /需要认证/.test(text(r)), text(r).replace(/\n/g, ' ⏎ '));
const audAuth = (await S.req({ op: 'audit', limit: 200 })).result.filter((x) => x.id > aud0 && x.tool === 'handle_auth');
expect('审计不记密码明文', audAuth.length >= 3 && audAuth.every((x) => !/s3cret|wrong/.test(x.args)), audAuth[0]?.args);
await S.tool('navigate', { tabId, url: PAGE });

console.log('== 5. 下载取回');
const DL = path.join(REPO, '.dev-run/m8-dl');
fs.rmSync(DL, { recursive: true, force: true }); fs.mkdirSync(DL, { recursive: true }); // 测试自己的下载目录, 每次清空
await cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL });
await S.tool('snapshot', { tabId });
const snap2 = text(await S.tool('snapshot', { tabId }));
const linkRef = (re) => snap2.split('\n').find((l) => re.test(l))?.match(/ref=(e\d+)/)?.[1];
r = await S.tool('download_get', { tabId });
expect('还没下载 → BAD_ARGS 说明', code(r) === 'BAD_ARGS' && /还没有完成的下载/.test(text(r)), text(r));
// 这个 tab 自第 3 节起在后台(别的控制方开了新 tab), 第 4 节又在后台导航过: 浏览器不把模拟点击送进这种页面
r = await S.tool('click', { tabId, ref: linkRef(/link "下载文本"/) });
const clicks = JSON.parse(JSON.parse(text(await S.tool('evaluate', { tabId, expression: 'JSON.stringify(window.clicks)' })).split('\n').at(-1)));
expect('后台加载的页面收不到点击 → 如实报 INPUT_NOT_DELIVERED, 不假装点到了', code(r) === 'INPUT_NOT_DELIVERED' && clicks === 0 && /tab_select/.test(text(r)), `${text(r).slice(0, 80)} · 页面收到 ${clicks} 次点击`);
await S.tool('tab_select', { tabId });
r = await S.tool('click', { tabId, ref: linkRef(/link "下载文本"/) });
expect('切到前台后点击送达', r.ok);
let lastDl = null;
const waitDl = async (re) => { for (let i = 0; i < 40; i++) { const x = await S.tool('download_get', { tabId }); lastDl = x; if (x.ok && re.test(text(x))) return x; await new Promise((res) => setTimeout(res, 150)); } console.log('    (最后一次 download_get: ' + text(lastDl).slice(0, 300) + ')'); return null; };
r = await waitDl(/bm-m7/);
expect('文本下载 → 直接返回内容', r?.ok && /browser mesh m7 download/.test(text(r)) && !text(r).includes(DL), text(r || {}).split('\n')[0]);
await S.tool('click', { tabId, ref: linkRef(/link "下载二进制"/) });
r = await waitDl(/bm-m8\.bin/);
expect('二进制下载 → 不给 as_base64 只返回信息', r?.ok && /as_base64/.test(text(r)) && !/base64:\n/.test(text(r)), text(r || {}).split('\n').slice(-1)[0]);
r = await S.tool('download_get', { tabId, as_base64: true });
const bin = Buffer.from(text(r).split('base64:\n')[1] || '', 'base64');
expect('as_base64 → 字节完全一致', bin.length === 256 && bin.every((v, i) => v === i), `${bin.length} 字节`);
const otherTab = Number(text(await S.tool('tab_new', { url: PAGE })).match(/tab (\d+)/)[1]);
r = await S.tool('download_get', { tabId: otherTab });
expect('别的 tab 拿不到这个 tab 的下载', code(r) === 'BAD_ARGS');
await S.tool('tab_close', { tabId: otherTab });
// S5: agent 刚在自己的 tab 里操作过, 用户在另一个没被控的 tab 里下载(经浏览器级 CDP 打开, 不经扩展) → 不能归给 agent 的 tab
await S.tool('press_key', { tabId, key: 'Shift' });
const dlT0 = Date.now(); const touched = () => fs.readdirSync(DL).filter((f) => fs.statSync(path.join(DL, f)).mtimeMs >= dlT0); // 同名文件会被直接覆盖, 看修改时间
const userTab = (await cdp('Target.createTarget', { url: `${PAGE}?user`, background: true })).result?.targetId;
{
  const us = (await cdp('Target.attachToTarget', { targetId: userTab, flatten: true })).result.sessionId;
  await new Promise((res) => setTimeout(res, 1000));
  await cdp('Runtime.evaluate', { expression: "[...document.querySelectorAll('a')].find((a) => a.textContent.includes('下载文本')).click()", userGesture: true }, us); // 带手势: 没手势的连续自动下载会被 Chrome 拦
}
await new Promise((res) => setTimeout(res, 3000));
expect('(前提)用户那次下载确实落盘了', touched().length === 1, touched().join(', ') || '没有文件被写');
r = await S.tool('download_get', { tabId });
expect('用户在没被控的 tab 里下载 → 不归给刚操作过的 agent tab', r.ok && /bm-m8\.bin/.test(text(r).split('\n')[0]), text(r).split('\n')[0]);
if (userTab) await cdp('Target.closeTarget', { targetId: userTab });
const audDl = (await S.req({ op: 'audit', limit: 200 })).result.filter((x) => x.id > aud0 && x.tool === 'download_get' && x.ok);
expect('审计只记长度不记内容', audDl.length >= 2 && audDl.every((x) => /^<\d+ 字符>$/.test(x.result)), audDl[0]?.result);

console.log('== 6. set_download_dir(专用 profile)');
r = await S.tool('set_download_dir', { path: dir, browser: 'profile:.dev-profile' }, 'e2e-m8sys');
expect('不是 daemon 拉起的专用 profile → NOT_ALLOWED', code(r) === 'NOT_ALLOWED' && /专用 profile/.test(text(r)), text(r));
r = await S.tool('browser_launch', { browser: 'dedicated:m8test' }, 'e2e-m8sys');
expect('拉起专用 profile dedicated:m8test', r.ok, text(r));
const ddir = fs.mkdtempSync(path.join(dir, 'dl-'));
r = await S.tool('set_download_dir', { path: path.join(os.tmpdir()), browser: 'dedicated:m8test' }, 'e2e-m8sys');
expect('开放目录之外 → NOT_ALLOWED', code(r) === 'NOT_ALLOWED', text(r));
r = await S.tool('set_download_dir', { path: ddir, browser: 'dedicated:m8test' }, 'e2e-m8sys');
expect('开放目录里 + system 授权 → 改成功', r.ok, text(r));
r = await S.tool('set_download_dir', { path: ddir, browser: 'dedicated:m8test' }); // 专用 profile 在跑、目录合法: 拦住它的只能是授权检查
expect('只有 read+act → 拒绝(要 system 授权)', code(r) === 'SCOPE_DENIED' && /system 授权/.test(text(r)), text(r));
const dTab = Number(text(await S.tool('tab_new', { url: PAGE, browser: 'dedicated:m8test' }, 'e2e-m8sys')).match(/tab (\d+)/)[1]);
const dSnap = text(await S.tool('snapshot', { tabId: dTab, browser: 'dedicated:m8test' }, 'e2e-m8sys'));
await S.tool('click', { tabId: dTab, browser: 'dedicated:m8test', ref: dSnap.split('\n').find((l) => /link "下载文本"/.test(l)).match(/ref=(e\d+)/)[1] }, 'e2e-m8sys');
let landed = false;
for (let i = 0; i < 40 && !landed; i++) { landed = fs.readdirSync(ddir).some((f) => /^bm-m7.*\.txt$/.test(f)); if (!landed) await new Promise((res) => setTimeout(res, 150)); }
expect('专用 profile 的下载落进新目录', landed, fs.readdirSync(ddir).join(','));

console.log('== 6a. 少弹窗推荐设置(cli.mjs quiet)');
r = await S.req({ op: 'quiet', browser: 'profile:.dev-profile', by: 'e2e' });
expect('不是 daemon 拉起的专用 profile → 不动', code(r) === 'NOT_ALLOWED', text(r));
r = await S.req({ op: 'quiet', browser: 'dedicated:m8test', by: 'e2e' });
const qLines = text(r).split('\n');
expect('专用 profile: 7 项全部写入', r.ok && qLines.length === 7 && qLines.every((l) => l.startsWith('✓')), qLines.filter((l) => !l.startsWith('✓')).join(' / ') || `${qLines.length} 项`);
const prefOf = async (k) => text(await S.tool('settings_get', { key: `pref.${k}`, browser: 'dedicated:m8test' }, 'e2e-m8sys'));
expect('读回: 保存密码 / 翻译已关', /= false/.test(await prefOf('credentials_enable_service')) && /= false/.test(await prefOf('translate.enabled')));
// 每项都有变更号, 能逐项回滚(这里全部回滚, 专用 profile 跨次保留, 下次运行从原状开始)
const ids = qLines.map((l) => Number(l.match(/变更 #(\d+)/)?.[1])).filter(Boolean);
let rolled = 0;
for (const id of ids.reverse()) if ((await S.tool('settings_rollback', { change_id: id, browser: 'dedicated:m8test' }, 'e2e-m8sys')).ok) rolled++;
expect('每项都能用变更号回滚', ids.length === 7 && rolled === 7, `${rolled}/${ids.length}`);
expect('回滚后恢复原值', /= true/.test(await prefOf('translate.enabled')), await prefOf('translate.enabled'));

r = await S.tool('select_account', { tabId, index: 0, browser: 'profile:.dev-profile' });
expect('日常 / 测试 profile → NOT_ALLOWED, 说明只支持专用 profile', code(r) === 'NOT_ALLOWED' && /专用 profile/.test(text(r)), text(r));
const { spawn } = await import('node:child_process');
const idp = spawn(process.execPath, [path.join(REPO, 'e2e/fedcm-idp.mjs')], { stdio: 'ignore' });
await new Promise((res) => setTimeout(res, 400));
const D8 = { browser: 'dedicated:m8test' }, seen = []; // 事件附在这个控制方之后的任意一次工具结果里
const sys = async (n, a) => { const x = await S.tool(n, { ...D8, ...a }, 'e2e-m8sys'); seen.push(text(x)); return x; };
const idpTab = Number(text(await sys('tab_new', { url: 'http://localhost:47898/login' })).match(/tab (\d+)/)[1]);
// required: 专用 profile 跨次保留, 回访用户默认会被浏览器自动重新登录(不弹框), 强制弹选择框
const rpTab = Number(text(await sys('tab_new', { url: 'http://127.0.0.1:47899/fedcm.html?required' })).match(/tab (\d+)/)[1]);
const goRef = text(await sys('snapshot', { tabId: rpTab })).split('\n').find((l) => /用 IdP 登录/.test(l)).match(/ref=(e\d+)/)[1];
const goClick = await sys('click', { tabId: rpTab, ref: goRef });
let sel = null, sawEvent = false;
for (let i = 0; i < 80; i++) {
  sel = await sys('select_account', { tabId: rpTab, account: 'yi@example.test' });
  if (/account_chooser/.test(text(sel))) sawEvent = true;
  if (sel.ok) break;
  await new Promise((res) => setTimeout(res, 150));
}
await sys('tabs_list', {});
expect('账号框弹出 → 事件推给控制方(列出账号)', sawEvent || seen.some((x) => /account_chooser.*yi@example\.test/.test(x)), seen.find((x) => /account_chooser/.test(x))?.split('\n').find((l) => /account_chooser/.test(l)));
expect('按邮箱选账号 → 成功', sel?.ok && /yi@example\.test/.test(text(sel)), sel?.ok ? text(sel).split('\n')[0] : `${text(sel || {}).split('\n')[0]} · 点击结果: ${text(goClick).replace(/\n/g, ' ⏎ ').slice(0, 200)}`);
let page = '';
for (let i = 0; i < 20 && !/TOKEN|ERR/.test(page); i++) { page = text(await sys('get_text', { tabId: rpTab })); await new Promise((res) => setTimeout(res, 150)); }
expect('页面拿到的是所选账号的凭证', /TOKEN token-for-a2/.test(page), page.split('\n').at(-1));
await sys('navigate', { tabId: rpTab, url: 'http://127.0.0.1:47899/fedcm.html?required' }); // 回访用户默认会自动重新认证, required 强制弹框
const goRef2 = text(await sys('snapshot', { tabId: rpTab })).split('\n').find((l) => /用 IdP 登录/.test(l)).match(/ref=(e\d+)/)[1];
await sys('click', { tabId: rpTab, ref: goRef2 });
let cancel = null;
for (let i = 0; i < 80; i++) { cancel = await sys('select_account', { tabId: rpTab, cancel: true }); if (cancel.ok) break; await new Promise((res) => setTimeout(res, 150)); }
page = '';
for (let i = 0; i < 20 && !/TOKEN|ERR/.test(page); i++) { page = text(await sys('get_text', { tabId: rpTab })); await new Promise((res) => setTimeout(res, 150)); }
expect('取消 → 账号框关闭, 页面收到拒绝', cancel?.ok && /ERR/.test(page), `${text(cancel || {}).split('\n')[0]} · ${page.split('\n').at(-1)}`);
r = await sys('select_account', { tabId: rpTab, index: 0 });
expect('没有账号框时 → BAD_ARGS', code(r) === 'BAD_ARGS', text(r));
await sys('tab_close', { tabId: idpTab }); await sys('tab_close', { tabId: rpTab });
idp.kill();
await S.tool('browser_close', { browser: 'dedicated:m8test' }, 'e2e-m8sys');

console.log('== 6c. 能用不能看: 浏览器自动填充已保存的账号');
// 经浏览器级 pipe 在测试 profile 里存一条假账号(chrome://password-manager 页自带的 passwordsPrivate; 重复添加报错无妨)
{
  const pm = (await cdp('Target.createTarget', { url: 'chrome://password-manager/passwords', background: true })).result.targetId;
  const sid = (await cdp('Target.attachToTarget', { targetId: pm, flatten: true })).result.sessionId;
  await new Promise((res) => setTimeout(res, 1500));
  await cdp('Runtime.evaluate', { expression: `chrome.passwordsPrivate.addPassword({ url: 'http://127.0.0.1:47899/login.html', username: 'fake-user@example.test', password: 'not-a-real-pw-123', note: '', useAccountStore: false }).catch(() => {})`, awaitPromise: true }, sid);
  await cdp('Target.closeTarget', { targetId: pm });
}
await S.tool('tab_select', { tabId });
await S.tool('navigate', { tabId, url: 'http://127.0.0.1:47899/login.html?m8' });
let lsnap = text(await S.tool('snapshot', { tabId }));
const lref = (re) => lsnap.split('\n').find((l) => re.test(l) && /ref=/.test(l)).match(/ref=(e\d+)/)[1];
// 同一张登录页换个源(localhost, 那里没有已存账号): 没有自动填充, 但有密码框也不让执行脚本(防止先埋脚本等自动填充, S4)
await S.tool('navigate', { tabId, url: 'http://localhost:47899/login.html?m8' });
r = await S.tool('evaluate', { tabId, expression: '1 + 1' });
expect('没有已存账号、只有密码框的登录页也不执行脚本', code(r) === 'PASSWORD_PROTECTED' && /密码输入框/.test(text(r)), text(r).split('\n')[0]);
await S.tool('navigate', { tabId, url: 'http://127.0.0.1:47899/login.html?m8' });
lsnap = text(await S.tool('snapshot', { tabId }));
r = await S.tool('click', { tabId, ref: lref(/textbox "用户名"/) });
expect('点用户名框 → 浏览器自动填充, 结果只报账号名', r.ok && /自动填充了已保存的账号 fake-(user|two)@example\.test/.test(text(r)), text(r).split('\n')[0]);
r = await S.tool('tabs_list');
expect('浏览器自动填充不算用户接管', !/\[paused\]/.test(text(r).split('\n').find((l) => l.includes(`tab ${tabId}`)) || ''));
r = await S.tool('evaluate', { tabId, expression: 'p.value' });
expect('之后执行脚本被拒(PASSWORD_PROTECTED), 拿不到明文', code(r) === 'PASSWORD_PROTECTED' && !/not-a-real-pw/.test(text(r)), text(r));
r = await S.tool('find', { tabId, selector: 'input[type=password]' });
expect('find 不返回密码框的值', r.ok && !/not-a-real-pw/.test(text(r)), text(r).split('\n').slice(-1)[0]);
lsnap = text(await S.tool('snapshot', { tabId }));
expect('snapshot 里密码只显示圆点', !/not-a-real-pw/.test(lsnap) && /textbox "密码".*value="•+"/.test(lsnap), lsnap.split('\n').find((l) => /密码/.test(l)));
const audPw = (await S.req({ op: 'audit', limit: 200 })).result.filter((x) => x.id > aud0);
expect('审计里没有密码明文', audPw.every((x) => !/not-a-real-pw/.test(`${x.args} ${x.result}`)));
await S.tool('navigate', { tabId, url: PAGE });
r = await S.tool('evaluate', { tabId, expression: '1 + 1' });
expect('离开这个页面后恢复执行脚本', r.ok, text(r).split('\n')[0]);

console.log('== 7. 审计 / 站点规则');
const aud = (await S.req({ op: 'audit', limit: 200 })).result.filter((x) => x.id > aud0 && x.tool === 'upload_file');
expect('审计里只有文件名和大小 / 路径, 没有文件内容', aud.length >= 5 && aud.every((x) => !x.args.includes(b64('中文内容 ok')) && !x.args.includes(b64('按钮'))) && aud.some((x) => /"bytes":/.test(x.args)), aud[0]?.args);
const rule = await S.req({ op: 'site_add', pattern: '127.0.0.1/m8.html', policy: 'read_only', note: 'e2e-m8', by: 'e2e' });
r = await S.tool('upload_file', { tabId, ref: f1, files: [{ name: 'x', content_base64: b64('1') }] });
expect('只读站点上不能上传', !r.ok && code(r) === 'SITE_READ_ONLY', text(r));
await S.req({ op: 'site_rm', target: String(rule.result.id), by: 'e2e' });

for (const g2 of (await S.req({ op: 'grants' })).result.grants.filter((x) => x.controller_agent === 'e2e-m8sys')) await S.req({ op: 'revoke', target: g2.grant_id, reason: 'e2e 清理', by: 'e2e' });
await S.req({ op: 'config', key: 'systemDirs', value: '', by: 'e2e' });
await S.tool('tab_close', { tabId });
await S.tool('tab_close', { tabId: sysTab }, 'e2e-m8sys');
S.close(); pipe.end();
console.log(`\n结果: ${pass} 通过, ${failN} 失败`);
process.exit(failN ? 1 : 0);
