// M6 远程支援 e2e(只在本机回环): 测试 daemon 当支援方, 测试浏览器里的扩展当被支援方(轻量模式那一套)
// 中继绑 127.0.0.1, 不做端口映射, 外面的设备连不进来。「被支援方点按钮」经 dev-chrome 的 pipe.sock 在支援窗口里派发真实点击
// 用法: e2e/isolated.sh e2e/support.mjs
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { CTL_SOCK } from '../packages/daemon/config.mjs';
import { extensionId } from '../packages/daemon/extsync.mjs';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);
const EXT = extensionId();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, failN = 0;
const expect = (label, cond, detail = '') => { cond ? pass++ : failN++; console.log(`  ${cond ? '✔' : '✘'} ${label}${detail ? ` · ${detail}` : ''}`); };
const code = (r) => (r.ok ? 'OK' : r.error.code);
const txt = (r) => (r.ok ? r.result?.text || '' : `[${r.error.code}] ${r.error.message}`);

function session() {
  const c = net.connect(CTL_SOCK); let b = '', seq = 0; const w = new Map();
  c.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); w.get(m.id)?.(m); w.delete(m.id); } });
  const req = (o) => new Promise((r) => { const id = ++seq; w.set(id, r); c.write(JSON.stringify({ ...o, id }) + '\n'); });
  return { req, tool: (name, args = {}) => req({ op: 'tool', name, args: { node: 'support', ...args }, controller: 'e2e-helper' }), close: () => c.end() };
}

// —— 被支援方的「手」: 测试实例的 CDP pipe ——
const pipe = net.connect(path.join(REPO, '.dev-run/pipe.sock'));
let pb = ''; const pw = [];
pipe.on('data', (d) => { pb += d; let i; while ((i = pb.indexOf('\n')) >= 0) { pw.shift()(JSON.parse(pb.slice(0, i))); pb = pb.slice(i + 1); } });
const cdp = (method, params, sessionId) => new Promise((r) => { pw.push(r); pipe.write(JSON.stringify({ method, params, sessionId }) + '\n'); });
const { result: { targetId } } = await cdp('Target.createTarget', { url: `chrome-extension://${EXT}/support.html`, newWindow: true });
const sid = (await cdp('Target.attachToTarget', { targetId, flatten: true })).result.sessionId;
const ev = async (expr) => (await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sid)).result.result?.value;
const waitFor = async (expr, ms = 8000) => { for (let t = 0; t < ms; t += 200) { const v = await ev(expr); if (v) return v; await sleep(200); } return null; };
async function click(selector) {
  const pos = await waitFor(`(() => { const b = document.querySelector(${JSON.stringify(selector)}); if (!b) return null; const r = b.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  if (!pos) return false;
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos[0], y: pos[1], button: 'left', clickCount: 1, buttons: 1 }, sid);
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos[0], y: pos[1], button: 'left', clickCount: 1 }, sid);
  return true;
}
const pageText = () => ev('document.body.innerText');

let serve = null;
if (!(await fetch('http://127.0.0.1:47899/form.html').then((r) => r.ok, () => false))) { serve = spawn(process.execPath, ['e2e/serve.mjs'], { cwd: REPO, stdio: 'ignore' }); await sleep(500); }
const H = session();
await H.req({ op: 'resume', by: 'e2e' });
await H.req({ op: 'support_close' });
await waitFor(`!!document.querySelector('[data-act]')`);
if (/结束协助|取消/.test(await pageText())) { await click('[data-act="end"]'); await sleep(500); }

console.log('== 1. 支援方开中继(本机回环)');
let r = await H.req({ op: 'support_open', method: 'local' });
const addr = r.result?.relay?.address;
expect('中继已开, 只绑 127.0.0.1', r.ok && /^ws:\/\/127\.0\.0\.1:\d+\/bm-relay$/.test(addr), addr);
const port = Number(addr.match(/:(\d+)\//)[1]);
const lsof = () => { try { return execFileSync('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }); } catch { return ''; } };
expect('监听只在 127.0.0.1', lsof().includes(`127.0.0.1:${port}`) && !/\*:\d+/.test(lsof()));

console.log('== 2. 被支援方请求支援 → 配对码');
await ev(`document.getElementById('relay').value = ${JSON.stringify(`127.0.0.1:${port}`)}`);
await click('[data-act="start"]');
const pcode = await waitFor(`(document.querySelector('.big')?.textContent || '').match(/^\\d{6}$/)?.[0]`);
expect('支援窗口显示 6 位配对码', !!pcode, pcode);

console.log('== 3. 错码 / 配对 / 校验码');
r = await H.req({ op: 'support_join', code: pcode === '000000' ? '111111' : '000000' });
expect('输错配对码 → 失败', !r.ok && /配对码/.test(r.error.message), r.error?.message);
r = await H.req({ op: 'support_join', code: pcode, name: 'e2e 支援方' });
expect('输对配对码 → 握手完成, 拿到校验码', r.ok && /^\d{6}$/.test(r.result.sas), r.ok && r.result.sas);
const hsas = r.result?.sas, sessId = r.result?.id;
const ssas = await waitFor(`[...document.querySelectorAll('.big')].map((x) => x.textContent).find((x) => /^\\d{6}$/.test(x) && x !== ${JSON.stringify(pcode)})`);
expect('两边校验码一致', hsas && hsas === ssas, `支援方 ${hsas} / 被支援方 ${ssas}`);
expect('确认页写明支援方名字和能做的事', !!(await waitFor(`/e2e 支援方[\\s\\S]*看页面、点击和输入/.test(document.body.innerText)`)));
r = await H.tool('tabs_list');
expect('对方允许之前调用 → APPROVAL_PENDING', code(r) === 'APPROVAL_PENDING', txt(r).slice(0, 50));

console.log('== 4. 允许 → 支援方操作被支援方浏览器');
await click('[data-act="accept"]');
expect('支援窗口进入协助中', !!(await waitFor(`/正在协助你/.test(document.body.innerText)`)));
r = await H.tool('tab_new', { url: 'http://127.0.0.1:47899/form.html' });
expect('tab_new', r.ok, txt(r).split('\n')[0]);
r = await H.tool('snapshot', { interactive_only: true });
const refName = txt(r).match(/textbox "姓名"[^\n]*\[ref=(e\d+)\]/)?.[1] || txt(r).match(/textbox[^\n]*\[ref=(e\d+)\]/)?.[1];
const refPw = txt(r).match(/\n[^\n]*(?:password|密码)[^\n]*\[ref=(e\d+)\]/i)?.[1];
expect('snapshot 拿到普通输入框和密码框', !!refName && !!refPw, `${refName} / ${refPw}`);
r = await H.tool('type', { ref: refName, text: 'support-ok', clear: true });
expect('普通输入框: 不用确认直接执行', r.ok, txt(r).split('\n')[0]);
r = await H.tool('browser_status');
expect('read + act 以外的 scope → SCOPE_DENIED', code(r) === 'SCOPE_DENIED', txt(r).slice(0, 60));

console.log('== 5. 高危动作逐次确认');
let p = H.tool('type', { ref: refPw, text: 'hunter2' });
expect('密码框输入 → 支援窗口弹出确认', !!(await waitFor(`/在密码框里输入/.test(document.body.innerText)`)));
await click('[data-act="no"]');
r = await p;
expect('被支援方点「不允许」→ NOT_CONFIRMED, 没有输入', code(r) === 'NOT_CONFIRMED', txt(r).slice(0, 50));
p = H.tool('type', { ref: refPw, text: 'hunter2' });
await waitFor(`/在密码框里输入/.test(document.body.innerText)`);
await click('[data-act="yes"]');
r = await p;
expect('点「允许这一次」→ 执行', r.ok, txt(r).split('\n')[0]);
p = H.tool('evaluate', { expression: 'document.title' });
expect('执行脚本 → 也要确认', !!(await waitFor(`/执行脚本/.test(document.body.innerText)`)));
await click('[data-act="no"]');
expect('拒绝后 evaluate 不执行', code(await p) === 'NOT_CONFIRMED');
r = await H.tool('snapshot', { interactive_only: true });
const refSubmit = txt(r).match(/button "提交"[^\n]*\[ref=(e\d+)\]/)?.[1] || txt(r).match(/button[^\n]*\[ref=(e\d+)\]/)?.[1];
p = H.tool('click', { ref: refSubmit });
const askedSubmit = await waitFor(`/提交/.test([...document.querySelectorAll('.ask')].map((x) => x.innerText).join(''))`, 4000);
if (askedSubmit) await click('[data-act="no"]');
r = await p;
expect('点提交按钮 → 确认(拒绝后不点)', askedSubmit && code(r) === 'NOT_CONFIRMED', `ref ${refSubmit} · ${code(r)}`);

console.log('== 6. 结束: 被支援方点「结束协助」→ 立即失效, 中继关掉');
await click('[data-act="end"]');
await sleep(800);
r = await H.tool('tabs_list');
expect('之后支援方调用 → 失败', !r.ok, code(r));
const st = (await H.req({ op: 'support_status' })).result;
expect('支援方看到会话已结束', st.sessions.find((x) => x.id === sessId)?.status === 'closed', st.sessions.find((x) => x.id === sessId)?.ended);
expect('会话全部结束后中继自动关闭, 端口不再监听', !st.relay && !lsof());
const aud = (await H.req({ op: 'audit', limit: 60 })).result;
expect('支援方审计: 开中继 / 配对(含校验码) / 允许 / 结束 都有记录', ['support_open', 'support_paired', 'support_accepted', 'support_ended', 'support_close'].every((t) => aud.some((x) => x.tool === t)));
expect('支援方审计: 转发的调用记了 node=support', aud.some((x) => x.kind === 'tool' && x.node === 'support' && x.tool === 'type'));

console.log('== 7. 支援方结束 / 急停');
await H.req({ op: 'support_open', method: 'local' });
const port2 = Number((await H.req({ op: 'support_status' })).result.relay.address.match(/:(\d+)\//)[1]);
await ev(`document.getElementById('relay') && (document.getElementById('relay').value = '127.0.0.1:${port2}')`);
await click('[data-act="start"]');
const code2 = await waitFor(`(document.querySelector('.big')?.textContent || '').match(/^\\d{6}$/)?.[0]`);
r = await H.req({ op: 'support_join', code: code2 });
await waitFor(`!!document.querySelector('[data-act="accept"]')`);
await click('[data-act="accept"]');
await waitFor(`/正在协助你/.test(document.body.innerText)`);
expect('第二次会话建立', (await H.tool('tabs_list')).ok);
await H.req({ op: 'stop', by: 'e2e' });
expect('支援方急停 → 被支援方那边会话结束', !!(await waitFor(`/已结束/.test(document.body.innerText)`)), (await pageText()).split('\n').slice(0, 2).join(' '));
expect('急停也关掉了中继', !(await H.req({ op: 'support_status' })).result.relay);
await H.req({ op: 'resume', by: 'e2e' });

console.log('== 8. 多候选地址(support-open auto): 连接码 / 逐个尝试 / 失败原因 / 连上后关掉没用上的');
const { encodeCandidates, parseTargets } = await import('../packages/protocol/index.mjs');
const pubBefore = (await H.req({ op: 'config' })).result?.relayPublicUrl ?? null;
await H.req({ op: 'config', key: 'relayPublicUrl', value: 'wss://relay.invalid/bm-relay', by: 'e2e' }); // 自备入口: 只为让本机入口监听开起来
r = await H.req({ op: 'support_open', method: 'auto' });
const cands = r.result?.relay?.candidates || [];
expect('auto 给出局域网 + 自备入口两个候选, 打成一个连接码', r.ok && cands.map((c) => c.k).join() === 'lan,external' && parseTargets(r.result.relay.address).length === 2, cands.map((c) => `${c.k} ${c.u}`).join(' / '));
const lanC = cands.find((c) => c.k === 'lan'), port3 = Number(lanC.u.match(/:(\d+)\//)[1]);
const listening = () => { try { return execFileSync('/usr/sbin/lsof', ['-nP', `-iTCP:${port3}`, '-sTCP:LISTEN'], { encoding: 'utf8' }); } catch { return ''; } };
expect('局域网和本机入口两个监听都开着', listening().includes(new URL(lanC.u).hostname) && listening().includes('127.0.0.1'));
// 全连不上: 一个立刻被拒, 一个一直没回应 → 页面列出每个候选的原因
// 「一直没回应」: 本机起一个只接受 TCP、从不回应 WebSocket 握手的黑洞端口(用不可路由地址的话, 有的网络会立刻回绝, 测不出超时)
const hole = net.createServer(() => {}); await new Promise((res) => hole.listen(0, '127.0.0.1', res));
const dead = encodeCandidates([{ k: 'lan', u: 'ws://127.0.0.1:1/bm-relay' }, { k: 'public', u: `ws://127.0.0.1:${hole.address().port}/bm-relay` }]);
await ev(`document.getElementById('relay').value = ${JSON.stringify(dead)}`);
await click('[data-act="start"]');
const why = await waitFor(`(() => { const t = document.body.innerText; return /连接被拒/.test(t) && /没有回应/.test(t) ? t : ''; })()`, 15000);
hole.close();
expect('都连不上 → 逐条说明原因(被拒 / 没回应, 带排查方向)', !!why && /防火墙/.test(why) && /80\/443|端口映射/.test(why), (why || await pageText()).split('\n').filter((l) => /被拒|回应/.test(l)).join(' | '));
// 第一个被拒, 第二个是真的局域网候选 → 自动换到下一个
const mixed = encodeCandidates([{ k: 'lan', u: 'ws://127.0.0.1:1/bm-relay' }, lanC]);
await ev(`document.getElementById('relay').value = ${JSON.stringify(mixed)}`);
await click('[data-act="start"]');
const code3 = await waitFor(`(document.querySelector('.big')?.textContent || '').match(/^\\d{6}$/)?.[0]`, 15000);
expect('第一个地址连不上 → 自动试下一个, 拿到配对码', !!code3, code3);
r = await H.req({ op: 'support_join', code: code3 });
let note = '';
for (let i = 0; i < 30 && !/已关闭/.test(note); i++) { note = (await H.req({ op: 'support_status' })).result.relay?.note || ''; await sleep(100); }
expect('配对后: 识别出走的是局域网, 关掉没用上的本机入口监听', /lan/.test(note) && /本机入口监听/.test(note) && !listening().includes('127.0.0.1') && listening().includes(new URL(lanC.u).hostname), note);
await click('[data-act="decline"]').catch(() => {});
await H.req({ op: 'support_close' });
await H.req({ op: 'config', key: 'relayPublicUrl', value: pubBefore ?? '', by: 'e2e' });

console.log(`\n结果: ${pass} 通过, ${failN} 失败`);
await cdp('Target.closeTarget', { targetId });
H.close(); pipe.end(); serve?.kill();
process.exit(failN ? 1 : 0);
