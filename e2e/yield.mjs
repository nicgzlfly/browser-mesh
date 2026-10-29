// 让位模式 e2e: 经 dev-chrome 的 pipe.sock 派发「不在派发窗口内」的 trusted 输入, 扮演用户
// 前置同 tools.sh; 截图存到 argv[2] 目录(可选)
import net from 'node:net';
import fs from 'node:fs';
import { ctl, closeCtl } from '../packages/daemon/ctl-client.mjs';

const OUT = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tool = async (name, args = {}) => { const r = await ctl({ op: 'tool', name, args, controller: 'e2e' }); return r.ok ? r.result.text : `[${r.error.code}] ${r.error.message}`; };
const shot = async (file) => { const r = await ctl({ op: 'tool', name: 'screenshot', args: { include_overlay: true }, controller: 'e2e' }); if (OUT && r.ok) fs.writeFileSync(`${OUT}/${file}`, Buffer.from(r.result.image.data, 'base64')); };

const pipe = net.connect(new URL('../.dev-run/pipe.sock', import.meta.url).pathname);
let pb = ''; const pw = [];
pipe.on('data', (d) => { pb += d; let i; while ((i = pb.indexOf('\n')) >= 0) { pw.shift()(JSON.parse(pb.slice(0, i))); pb = pb.slice(i + 1); } });
const cdp = (method, params, sessionId) => new Promise((r) => { pw.push(r); pipe.write(JSON.stringify({ method, params, sessionId }) + '\n'); });

console.log('1.', (await tool('tab_new', { url: 'http://127.0.0.1:47899/form.html?yield' })).split('\n')[0]);
const { result: { targetInfos } } = await cdp('Target.getTargets');
const target = targetInfos.find((t) => t.type === 'page' && t.url.includes('form.html?yield'));
const { result: { sessionId } } = await cdp('Target.attachToTarget', { targetId: target.targetId, flatten: true });
const userClick = async (x, y) => {
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1 }, sessionId);
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sessionId);
};

console.log('2. agent 自己点一次(在派发窗口内, 不应触发让位):', (await tool('click', { x: 300, y: 300 })).split('\n')[0]);
console.log('   tabs_list:', (await tool('tabs_list')).split('\n').find((l) => l.includes('?yield')));

await userClick(400, 400); await sleep(300);
console.log('3. 「用户」点了页面 →', (await tool('tabs_list')).split('\n').find((l) => l.includes('?yield')));
console.log('   写工具 click:', (await tool('click', { x: 300, y: 300 })).split('\n')[0]);
console.log('   读工具 get_text:', (await tool('get_text', { max_chars: 30 })).split('\n')[0]);
await shot('yield-paused.png');

const { result: { result: { value: [w, h] } } } = await cdp('Runtime.evaluate', { expression: '[innerWidth, innerHeight]', returnByValue: true }, sessionId);
await userClick(w - 40, h - 26); await sleep(300); // 右下角「交还」按钮
console.log('4. 「用户」点了交还 →', (await tool('tabs_list')).split('\n').find((l) => l.includes('?yield')));
console.log('   写工具 click:', (await tool('click', { x: 300, y: 300 })).split('\n')[0]);
await shot('yield-resumed.png');

await cdp('Target.detachFromTarget', { sessionId });
console.log('5. 审计里的事件:', JSON.stringify((await ctl({ op: 'audit', limit: 12 })).result.filter((x) => x.kind === 'event').map((x) => `${x.tool}:${x.result || ''}`)));
await tool('tab_close');
pipe.end(); closeCtl();
