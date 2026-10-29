// UPnP 端口映射实测一次: 申请(租期 60s) → 核对 → 删除 → 确认路由器上没有 browser-mesh 的残留映射
// 会在路由器上短暂开一个公网端口, 默认不跑: BM_E2E_TOUCH_NETWORK=1 node e2e/upnp-once.mjs
// 映射指向一个没有任何程序监听的内部端口: 映射存在的那几秒里外面连进来也只会被拒绝
import net from 'node:net';
import * as E from '../packages/daemon/expose.mjs';

if (process.env.BM_E2E_TOUCH_NETWORK !== '1') { console.log('已跳过(会改路由器端口映射, 需人工授权: BM_E2E_TOUCH_NETWORK=1)'); process.exit(0); }
let pass = 0, failN = 0;
const expect = (label, cond, detail = '') => { cond ? pass++ : failN++; console.log(`  ${cond ? '✔' : '✘'} ${label}${detail ? ` · ${detail}` : ''}`); };

// 找一个本机没人监听的端口: 先占住拿到号, 立刻放掉
const idle = await new Promise((r) => { const s = net.createServer().listen(0, E.lanIp(), () => { const p = s.address().port; s.close(() => r(p)); }); });
const g = await E.igd();
expect('测试前路由器上没有 browser-mesh 映射', (await E.upnpList(g)).length === 0);
const t0 = Date.now();
const m = await E.expose({ method: 'upnp', internalPort: idle, leaseSec: 60, description: 'browser-mesh-test', log: console.log });
try {
  const e = await E.upnpGet(g, m.publicPort);
  expect('映射已生效, 指向本机局域网 IP 的空闲端口', e?.NewInternalClient === E.lanIp() && Number(e.NewInternalPort) === idle, `${m.publicHost}:${m.publicPort} → ${e?.NewInternalClient}:${e?.NewInternalPort}`);
  expect('租期 ≤ 60 秒(daemon 崩了也会自动过期)', Number(e?.NewLeaseDuration) > 0 && Number(e?.NewLeaseDuration) <= 60, `剩余 ${e?.NewLeaseDuration}s`);
} finally { await m.close(); }
const held = Date.now() - t0;
expect('删除后查不到这条映射', (await E.upnpGet(g, m.publicPort)) === null);
expect('路由器上没有任何 browser-mesh 残留映射', (await E.upnpList(g)).length === 0);
expect(`映射存在时间 ${held}ms < 60s`, held < 60000);
console.log(`\n结果: ${pass} 通过, ${failN} 失败`);
process.exit(failN ? 1 : 0);
