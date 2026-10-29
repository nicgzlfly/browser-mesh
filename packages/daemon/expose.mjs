// 远程支援的中继按需对外开放(spec §8; 不默认常开任何公网端口)。可插拔:
//   local    —— 只绑 127.0.0.1(测试 / 配合用户自己的反向隧道)
//   lan      —— 绑局域网 IP, 不做端口映射(同一局域网内支援)
//   upnp     —— 绑局域网 IP + 向路由器申请带租期的端口映射(UPnP-IGD), 结束即删; daemon 崩了靠租期自动过期
//   natpmp   —— 同上, 用 NAT-PMP(RFC 6886)
//   external —— 用户自备公网入口(VPS 中继 / 反向隧道): 本机只绑 127.0.0.1, 对外地址由 config.relayPublicUrl 给出
import dgram from 'node:dgram';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

export const DESC = 'browser-mesh';

export function gateway() {
  try { return execFileSync('/sbin/route', ['-n', 'get', 'default'], { encoding: 'utf8' }).match(/gateway: (\d+\.\d+\.\d+\.\d+)/)?.[1] || null; } catch { return null; }
}
// 和网关同网段的本机 IPv4
export function lanIp(gw = gateway()) {
  const all = Object.values(os.networkInterfaces()).flat().filter((i) => i.family === 'IPv4' && !i.internal);
  const pre = gw?.split('.').slice(0, 3).join('.');
  return (all.find((i) => pre && i.address.startsWith(pre + '.')) || all[0])?.address || null;
}

// —— NAT-PMP ——
// 只认网关本身发回来的、长度和操作码都对得上的响应
function pmp(gw, msg, { port = 5351, timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    const done = (f, v) => { clearTimeout(t); s.close(); f(v); };
    const t = setTimeout(() => done(reject, new Error('NAT-PMP 网关无响应')), timeoutMs);
    s.on('error', (e) => done(reject, e));
    s.on('message', (m, from) => {
      if (from.address !== gw || from.port !== port) return;
      if (m.length < (msg[1] === 0 ? 12 : 16) || m[0] !== 0 || m[1] !== 128 + msg[1]) return;
      done(resolve, m);
    });
    s.send(msg, port, gw);
  });
}
export async function pmpExternalIp(gw = gateway(), port) {
  const m = await pmp(gw, Buffer.from([0, 0]), { port });
  if (m.readUInt16BE(2)) throw new Error(`NAT-PMP 错误码 ${m.readUInt16BE(2)}`);
  return [...m.subarray(8, 12)].join('.');
}
async function pmpMap(gw, internal, external, lifetime, port) {
  const b = Buffer.alloc(12); b[0] = 0; b[1] = 2; b.writeUInt16BE(internal, 4); b.writeUInt16BE(external, 6); b.writeUInt32BE(lifetime, 8);
  const m = await pmp(gw, b, { port });
  if (m.readUInt16BE(2)) throw new Error(`NAT-PMP 映射失败, 错误码 ${m.readUInt16BE(2)}`);
  return { external: m.readUInt16BE(10), lifetime: m.readUInt32BE(12) };
}

// —— UPnP-IGD ——
function ssdp(timeoutMs = 2500) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4'); const locs = new Set();
    // 出错 / 超时都走这一个收尾: 只 close 一次, 清掉定时器(socket 关了以后再 close 会抛 ERR_SOCKET_DGRAM_NOT_RUNNING)
    let done = false, timer = null;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); try { s.close(); } catch {} resolve([...locs]); };
    s.on('error', finish);
    s.on('message', (m) => { const l = String(m).match(/location:\s*(http:\/\/\d+\.\d+\.\d+\.\d+[^\s]*)/i)?.[1]; if (l) locs.add(l); });
    s.bind(() => { for (const st of ['urn:schemas-upnp-org:service:WANIPConnection:1', 'urn:schemas-upnp-org:service:WANPPPConnection:1']) s.send(`M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`, 1900, '239.255.255.250', (e) => e && finish()); });
    timer = setTimeout(finish, timeoutMs);
  });
}
export async function igd() {
  for (const loc of await ssdp()) {
    const xml = await (await fetch(loc, { signal: AbortSignal.timeout(3000) })).text();
    for (const svc of xml.split('<service>').slice(1)) {
      const type = svc.match(/<serviceType>([^<]+)</)?.[1];
      if (!/WAN(IP|PPP)Connection/.test(type || '')) continue;
      return { type, control: new URL(svc.match(/<controlURL>([^<]+)</)[1], loc).href };
    }
  }
  throw new Error('局域网里没找到支持 UPnP 端口映射的路由器');
}
const xe = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
async function soap(g, action, args = {}) {
  const body = `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${g.type}">${Object.entries(args).map(([k, v]) => `<${k}>${xe(v)}</${k}>`).join('')}</u:${action}></s:Body></s:Envelope>`;
  const r = await fetch(g.control, { method: 'POST', body, headers: { 'content-type': 'text/xml; charset="utf-8"', soapaction: `"${g.type}#${action}"` }, signal: AbortSignal.timeout(4000) });
  const text = await r.text();
  if (!r.ok) { const code = text.match(/<errorCode>(\d+)</)?.[1]; throw Object.assign(new Error(`UPnP ${action} 失败 ${code || r.status}: ${text.match(/<errorDescription>([^<]*)</)?.[1] || ''}`), { upnpCode: Number(code) }); }
  const out = {}; for (const m of text.matchAll(/<(New\w+)>([^<]*)<\/\1>/g)) out[m[1]] = m[2];
  return out;
}
export const upnpExternalIp = async (g) => (await soap(g, 'GetExternalIPAddress')).NewExternalIPAddress;
export async function upnpGet(g, external) {
  try { return await soap(g, 'GetSpecificPortMappingEntry', { NewRemoteHost: '', NewExternalPort: external, NewProtocol: 'TCP' }); }
  catch (e) { if (e.upnpCode === 714) return null; throw e; }
}
// 列出路由器上所有描述以 browser-mesh 开头的映射(确认没有残留用)
export async function upnpList(g, prefix = DESC) {
  const out = [];
  for (let i = 0; i < 4096; i++) {
    // 713 = 索引越界(枚举完了); 别的错误不能当成「没有了」, 否则会把残留误报成干净
    let e; try { e = await soap(g, 'GetGenericPortMappingEntry', { NewPortMappingIndex: i }); } catch (err) { if (err.upnpCode === 713) break; throw err; }
    if ((e.NewPortMappingDescription || '').startsWith(prefix)) out.push(e);
  }
  return out;
}

const randPort = () => 49152 + Math.floor(Math.random() * 16000);

// 申请映射; 返回 { publicHost, publicPort, close() }。租期过半就续租(会话可以比租期长); close 停止续租并删除映射,
// 删除失败时靠租期过期。申请成功之后的任何一步出错, 都先删掉映射再报错
// gw / pmpPort 只给测试用(本机假网关)
export async function expose({ method, internalPort, leaseSec = 600, description = DESC, log = () => {}, gw: gwArg, pmpPort }) {
  const gw = gwArg || gateway(), ip = lanIp(gw);
  let add, del, pub, ext = null, lease = leaseSec;
  if (method === 'upnp') {
    const g = await igd();
    add = () => soap(g, 'AddPortMapping', { NewRemoteHost: '', NewExternalPort: ext, NewProtocol: 'TCP', NewInternalPort: internalPort, NewInternalClient: ip, NewEnabled: 1, NewPortMappingDescription: description, NewLeaseDuration: leaseSec });
    del = () => soap(g, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: ext, NewProtocol: 'TCP' });
    for (let i = 0; i < 5 && !ext; i++) {
      const p = randPort();
      if (await upnpGet(g, p)) continue;
      ext = p; await add().catch((e) => { ext = null; throw e; });
    }
    if (!ext) throw new Error('UPnP: 连续 5 个随机端口都被占用, 未申请映射');
    pub = () => upnpExternalIp(g);
  } else if (method === 'natpmp') {
    const m = await pmpMap(gw, internalPort, randPort(), leaseSec, pmpPort);
    ext = m.external; lease = m.lifetime;
    add = () => pmpMap(gw, internalPort, ext, leaseSec, pmpPort);
    del = () => pmpMap(gw, internalPort, 0, 0, pmpPort);
    pub = () => pmpExternalIp(gw, pmpPort);
  } else throw new Error(`不支持的开放方式 ${method}`);
  // 续租串行(上一次没回来就不发下一次)。close 停掉续租后马上删; 在途的续租如果在 close 之后才回来,
  // 网关那边可能已经把映射重建了, 所以晚到的续租一律补删一次。续租请求发出去但回包丢了的情况只能靠租期过期
  let renew = null, closed = false, renewing = null;
  const drop = async (why) => {
    try { await del(); log(`[expose] ${method} 映射 ${ext} 已删除${why}`); } catch (e) { log(`[expose] 删除映射失败(租期 ${lease}s 后自动过期): ${e.message}`); }
  };
  const close = async () => {
    if (closed) return; closed = true; clearInterval(renew);
    await drop('');
  };
  let host;
  try { host = await pub(); } catch (e) { await close(); throw e; }
  renew = setInterval(() => {
    if (closed || renewing) return;
    renewing = add().then(() => closed && drop('(关闭后才回来的续租, 补删)'), (e) => log(`[expose] 续租失败: ${e.message}`)).finally(() => { renewing = null; });
  }, Math.max(1000, (lease * 1000) / 2));
  renew.unref?.();
  log(`[expose] ${method} 映射 ${host}:${ext} → ${ip}:${internalPort}, 租期 ${lease}s(过半续租)`);
  return { method, publicHost: host, publicPort: ext, lanIp: ip, leaseSec: lease, close };
}

// 中继应该绑在哪: 端口映射 / 局域网 → 局域网 IP; local / external → 127.0.0.1
export const bindHostFor = (method) => (['upnp', 'natpmp', 'lan'].includes(method) ? lanIp() : '127.0.0.1');
