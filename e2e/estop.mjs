// 急停入口 e2e: ①页面「停止」单击不急停、3 秒内连点两次才急停 ②弹出页「断开全部」按钮 ③CLI 急停端到端计时
// 「用户点击」经 dev-chrome 的 pipe.sock 派发(trusted, 不在派发窗口内); 截图存 argv[2] 目录(可选)
import net from 'node:net';
import fs from 'node:fs';
import { ctl, closeCtl } from '../packages/daemon/ctl-client.mjs';

const OUT = process.argv[2];
import { extensionId } from '../packages/daemon/extsync.mjs';
const EXT = extensionId();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tool = async (name, args = {}) => { const r = await ctl({ op: 'tool', name, args, controller: 'e2e' }); return r.ok ? r.result : { error: r.error }; };
const stopped = async () => (await ctl({ op: 'status' })).result.stopped;
const resume = () => ctl({ op: 'resume', by: 'e2e' });

const pipe = net.connect(new URL('../.dev-run/pipe.sock', import.meta.url).pathname);
let pb = ''; const pw = [];
pipe.on('data', (d) => { pb += d; let i; while ((i = pb.indexOf('\n')) >= 0) { pw.shift()(JSON.parse(pb.slice(0, i))); pb = pb.slice(i + 1); } });
const cdp = (method, params, sessionId) => new Promise((r) => { pw.push(r); pipe.write(JSON.stringify({ method, params, sessionId }) + '\n'); });
async function session(urlPart) {
  const { result: { targetInfos } } = await cdp('Target.getTargets');
  const t = targetInfos.find((x) => x.type === 'page' && x.url.includes(urlPart));
  return (await cdp('Target.attachToTarget', { targetId: t.targetId, flatten: true })).result.sessionId;
}
const click = async (s, x, y) => {
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1 }, s);
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, s);
};
const evalIn = async (s, expression) => (await cdp('Runtime.evaluate', { expression, returnByValue: true }, s)).result.result.value;
const shotPipe = async (s, file) => { if (!OUT) return; const r = await cdp('Page.captureScreenshot', { format: 'png' }, s); fs.writeFileSync(`${OUT}/${file}`, Buffer.from(r.result.data, 'base64')); };

await resume();
console.log('== ① 页面右下角「停止」两步确认');
await tool('tab_new', { url: 'http://127.0.0.1:47899/form.html?estop' });
const s1 = await session('form.html?estop');
// 每次点击前重新量视口: 扩展 attach 后调试提示条会异步出现, 视口变矮约 56px(docs/chrome-notes.md), 只量一次会点到视口外
const stopBtn = async (dx) => { const [w, h] = await evalIn(s1, '[innerWidth, innerHeight]'); await click(s1, w - dx, h - 26); };
await sleep(1500);
await stopBtn(40); await sleep(300);
console.log('  单击一次后 stopped =', await stopped(), '(期望 false)');
await shotPipe(s1, 'estop-confirm.png');
await sleep(3300);
await stopBtn(40); await sleep(300);
console.log('  隔 3.3 秒再点一次后 stopped =', await stopped(), '(期望 false: 确认窗口已过)');
await stopBtn(100); await sleep(200); // 确认态时按钮变宽, 点偏左一点
await stopBtn(100); await sleep(500);
console.log('  3 秒内连点两次后 stopped =', await stopped(), '(期望 true)');
await cdp('Target.detachFromTarget', { sessionId: s1 });
await resume();

console.log('== ② 弹出页「断开全部」按钮');
await tool('tab_new', { url: 'http://127.0.0.1:47899/form.html?popup' });
await cdp('Target.createTarget', { url: `chrome-extension://${EXT}/popup.html` }); await sleep(1200);
const s2 = await session('popup.html');
await shotPipe(s2, 'popup-before.png');
console.log('  弹出页状态:', await evalIn(s2, `document.getElementById('pill').textContent + ' | ' + document.getElementById('tabs').innerText.replace(/\\n/g, ' / ')`));
const [bx, by] = await evalIn(s2, `(() => { const r = document.getElementById('estop').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
await click(s2, bx, by); await sleep(1800);
console.log('  点「断开全部」后 stopped =', await stopped(), '(期望 true) · 弹出页:', await evalIn(s2, `document.getElementById('pill').textContent + ' | ' + document.getElementById('status').textContent`));
await shotPipe(s2, 'popup-after.png');
await cdp('Page.close', {}, s2);
await resume();

console.log('== ③ CLI 急停端到端计时(3 个受控 tab)');
for (const q of ['a', 'b', 'c']) await tool('tab_new', { url: `http://127.0.0.1:47899/form.html?t=${q}` });
const listed = (await tool('tabs_list')).text.split('\n').filter((l) => l.includes('[controlled]')).length;
const t0 = Date.now();
await ctl({ op: 'stop', by: 'e2e' });
console.log(`  cli stop 返回 ${Date.now() - t0}ms; 急停前受控 tab ${listed} 个`);
await sleep(800);
const ev = (await ctl({ op: 'audit', limit: 5 })).result.find((x) => x.tool === 'released');
console.log('  审计 released 事件:', ev ? `${ev.result}, 端到端 ${ev.ms}ms` : '没收到');
await resume();
console.log('  急停后 tabs_list 受控数:', (await tool('tabs_list')).text.split('\n').filter((l) => l.includes('[controlled]')).length);
pipe.end(); closeCtl();
