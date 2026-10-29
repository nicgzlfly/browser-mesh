// 远程支援的端到端加密(spec §8): daemon(支援方)与扩展(被支援方)共用; 中继只转发, 看不到明文
// 只用 WebCrypto(globalThis.crypto.subtle), 不许 import 任何东西 —— 扩展 service worker 里也要能直接跑
//
// 握手(经中继, 明文):
//   支援方 H → commit = SHA-256(pubH)        先承诺自己的公钥, 防中间人「看了对方公钥再挑一把」去凑校验码
//   被支援方 S → pubS
//   H → reveal pubH                          S 核对 SHA-256(pubH) == commit, 不符立即断开
// 两边: shared = X25519(私钥, 对方公钥); th = SHA-256(版本 | 配对码 | pubH | pubS)
//   h2s / s2h 两把 AES-256-GCM 密钥 = HKDF(shared, salt = th, info = 方向); 校验码 sas = HKDF(..., 'sas') 取 6 位数字
// 配对码由中继发给被支援方, 网络上能被看到, 所以它挡不住网络中间人: 防中间人靠双方口头核对 sas(中间人换了公钥, 两边 sas 只有百万分之一的概率碰巧相同, 所以必须真的念出来核对)
// 密文帧 { k: 'box', n, ct }: nonce = 方向(4 字节) + 序号(8 字节); 序号必须严格 +1, 重放 / 乱序 / 篡改一律解密失败并终止会话

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder(), dec = new TextDecoder();
const VERSION = 'bm-e2e-v1';

export const b64 = (u8) => { let s = ''; for (const x of u8) s += String.fromCharCode(x); return btoa(s); };
export const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const cat = (...a) => { const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let o = 0; for (const x of a) { out.set(x, o); o += x.length; } return out; };
const sha256 = async (u8) => new Uint8Array(await subtle.digest('SHA-256', u8));

export class E2EError extends Error { constructor(code, message) { super(message); this.code = code; } }

export async function keyPair() {
  const kp = await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
  return { priv: kp.privateKey, pub: b64(new Uint8Array(await subtle.exportKey('raw', kp.publicKey))) };
}

export const commitOf = async (pub) => b64(await sha256(unb64(pub)));

// 被支援方收到 reveal 后调用: 承诺对不上 = 有人在中间换了公钥
export async function checkCommit(commit, pub) {
  if ((await commitOf(pub)) !== commit) throw new E2EError('E2E_COMMIT', '支援方公钥与先前的承诺不符(可能有中间人), 会话已终止');
}

// role: 'helper'(支援方) | 'supported'(被支援方)
export async function session({ role, priv, pubH, pubS, code }) {
  if (!/^\d{6}$/.test(String(code))) throw new E2EError('E2E_CODE', '配对码应为 6 位数字');
  const peer = await subtle.importKey('raw', unb64(role === 'helper' ? pubS : pubH), { name: 'X25519' }, false, []);
  const shared = new Uint8Array(await subtle.deriveBits({ name: 'X25519', public: peer }, priv, 256));
  const th = await sha256(cat(enc.encode(`${VERSION}|${code}|`), unb64(pubH), unb64(pubS)));
  const base = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey', 'deriveBits']);
  const key = (info) => subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: th, info: enc.encode(info) }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const [h2s, s2h] = await Promise.all([key('h2s'), key('s2h')]);
  const sasBits = new DataView(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: th, info: enc.encode('sas') }, base, 32));
  const sas = String(sasBits.getUint32(0) % 1000000).padStart(6, '0');
  const [sendKey, recvKey, sendTag, recvTag] = role === 'helper' ? [h2s, s2h, 1, 2] : [s2h, h2s, 2, 1];
  let sendN = 0, recvN = 0, dead = false, keys = { send: sendKey, recv: recvKey };
  const nonce = (tag, n) => { const v = new DataView(new ArrayBuffer(12)); v.setUint32(0, tag); v.setBigUint64(4, BigInt(n)); return new Uint8Array(v.buffer); };
  const aad = (n) => cat(th, enc.encode(`|${n}`));
  // 收和发各自串行: 收 —— 上一帧解密完、序号推进之后才检查下一帧, 同一密文并发送进来也只有一次能过;
  // 发 —— 按序号顺序完成加密, 调用方按完成顺序发出去, 对方就不会因为乱序终止会话
  let rq = Promise.resolve(), sq = Promise.resolve();
  const queued = (q, fn) => { const p = q.then(fn); return [p, p.catch(() => {})]; };
  const MAX_N = 2 ** 48; // 远小于 nonce 的 64 位计数空间; 到了就终止, 要重新握手
  async function sealOne(obj) {
    if (dead) throw new E2EError('E2E_DEAD', '会话已终止');
    if (sendN >= MAX_N) { dead = true; throw new E2EError('E2E_DEAD', '消息数到上限, 会话已终止'); }
    const n = ++sendN;
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce(sendTag, n), additionalData: aad(n) }, keys.send, enc.encode(JSON.stringify(obj))));
    return { k: 'box', n, ct: b64(ct) };
  }
  async function openOne(frame) {
    if (dead) throw new E2EError('E2E_DEAD', '会话已终止');
    if (frame?.k !== 'box' || frame.n !== recvN + 1) { dead = true; throw new E2EError('E2E_REPLAY', `密文序号不对(期望 ${recvN + 1}, 收到 ${frame?.n}): 重放或乱序, 会话已终止`); }
    try {
      const pt = await subtle.decrypt({ name: 'AES-GCM', iv: nonce(recvTag, frame.n), additionalData: aad(frame.n) }, keys.recv, unb64(frame.ct));
      if (dead) throw new Error('dead');
      recvN = frame.n;
      return JSON.parse(dec.decode(pt));
    } catch { dead = true; throw new E2EError('E2E_TAMPER', '密文校验失败(被篡改或密钥不一致), 会话已终止'); }
  }
  return {
    sas,
    seal(obj) { let p; [p, sq] = queued(sq, () => sealOne(obj)); return p; },
    open(frame) { let p; [p, rq] = queued(rq, () => openOne(frame)); return p; },
    // 会话结束: 之后一律 E2E_DEAD, 并放掉对密钥的引用(JS 做不到物理擦除内存, 至少不再持有可用的密钥)
    destroy() { dead = true; keys = { send: null, recv: null }; shared.fill(0); },
  };
}
