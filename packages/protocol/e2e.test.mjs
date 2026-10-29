// 远程支援端到端加密单测: 正常往返 + 对抗(错码 / 换公钥中间人 / 违背承诺 / 重放 / 乱序 / 篡改 / 反射)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keyPair, commitOf, checkCommit, session, unb64, b64 } from './e2e.mjs';

async function pair(codeH = '123456', codeS = codeH) {
  const H = await keyPair(), S = await keyPair();
  const h = await session({ role: 'helper', priv: H.priv, pubH: H.pub, pubS: S.pub, code: codeH });
  const s = await session({ role: 'supported', priv: S.priv, pubH: H.pub, pubS: S.pub, code: codeS });
  return { H, S, h, s };
}
const rejects = (p, code) => assert.rejects(p, (e) => e.code === code);

test('正常握手: 两边校验码一致, 双向收发', async () => {
  const { h, s } = await pair();
  assert.match(h.sas, /^\d{6}$/);
  assert.equal(h.sas, s.sas);
  assert.deepEqual(await s.open(await h.seal({ call: 'tabs_list' })), { call: 'tabs_list' });
  assert.deepEqual(await h.open(await s.seal({ ok: true, text: '中文 ✓' })), { ok: true, text: '中文 ✓' });
  assert.deepEqual(await s.open(await h.seal({ n: 2 })), { n: 2 });
});

test('密文里看不到明文', async () => {
  const { h } = await pair();
  const f = await h.seal({ secret: 'hunter2-password' });
  assert.ok(!new TextDecoder().decode(unb64(f.ct)).includes('hunter2'));
  assert.ok(!JSON.stringify(f).includes('hunter2'));
});

test('两边配对码不同 → 校验码不同, 密文解不开', async () => {
  const { h, s } = await pair('123456', '654321');
  assert.notEqual(h.sas, s.sas);
  await rejects(s.open(await h.seal({ x: 1 })), 'E2E_TAMPER');
});

test('中间人换公钥: 两段各自的校验码对不上', async () => {
  const H = await keyPair(), S = await keyPair(), M = await keyPair();
  // 中间人对 H 冒充 S(给 H 的是 M.pub), 对 S 冒充 H
  const h = await session({ role: 'helper', priv: H.priv, pubH: H.pub, pubS: M.pub, code: '111111' });
  const s = await session({ role: 'supported', priv: S.priv, pubH: M.pub, pubS: S.pub, code: '111111' });
  assert.notEqual(h.sas, s.sas);
});

test('承诺: 中间人事后换支援方公钥 → checkCommit 拒绝', async () => {
  const H = await keyPair(), M = await keyPair();
  const c = await commitOf(H.pub);
  await checkCommit(c, H.pub);
  await rejects(checkCommit(c, M.pub), 'E2E_COMMIT');
});

test('重放同一帧 → 拒绝, 之后会话作废', async () => {
  const { h, s } = await pair();
  const f = await h.seal({ a: 1 });
  await s.open(f);
  await rejects(s.open(f), 'E2E_REPLAY');
  await rejects(s.open(await h.seal({ a: 2 })), 'E2E_DEAD');
});

test('乱序 / 跳号 → 拒绝', async () => {
  const { h, s } = await pair();
  await h.seal({ a: 1 });
  await rejects(s.open(await h.seal({ a: 2 })), 'E2E_REPLAY');
});

test('篡改密文 / 改序号重放 / 改帧类型 → 拒绝', async () => {
  for (const mutate of [
    (f) => { const b = unb64(f.ct); b[3] ^= 1; return { ...f, ct: b64(b) }; },
    (f) => { const b = unb64(f.ct); b[b.length - 1] ^= 0x80; return { ...f, ct: b64(b) }; },
    (f) => ({ ...f, ct: f.ct.slice(0, -8) + 'AAAAAAA=' }),
    (f) => ({ ...f, k: 'plain' }),
  ]) {
    const { h, s } = await pair();
    await assert.rejects(s.open(mutate(await h.seal({ cmd: 'click' }))), (e) => ['E2E_TAMPER', 'E2E_REPLAY'].includes(e.code));
  }
  // 拿第 1 帧冒充第 2 帧(改 n): nonce / AAD 都绑了序号, 解不开
  const { h, s } = await pair();
  const f1 = await h.seal({ a: 1 });
  await s.open(f1);
  await h.seal({ a: 2 });
  await rejects(s.open({ ...f1, n: 2 }), 'E2E_TAMPER');
});

test('反射: 把支援方发出的帧原样回给支援方 → 解不开(两个方向密钥不同)', async () => {
  const { h } = await pair();
  await rejects(h.open(await h.seal({ a: 1 })), 'E2E_TAMPER');
});

test('另一次会话的帧不能用在这次会话里', async () => {
  const a = await pair(), b = await pair();
  await rejects(b.s.open(await a.h.seal({ a: 1 })), 'E2E_TAMPER');
});

test('配对码格式不对 → 拒绝建会话', async () => {
  const H = await keyPair(), S = await keyPair();
  await rejects(session({ role: 'helper', priv: H.priv, pubH: H.pub, pubS: S.pub, code: '12345' }), 'E2E_CODE');
});
