// browser_ui 按按钮后的核对(pressAndVerify): 只信「界面没了」, 不信「按了」
import test from 'node:test';
import assert from 'node:assert/strict';
import { pressAndVerify } from './ui.mjs';

const T = 'http://a.localhost wants to: Control and reprogram your MIDI devices';
// 假助手: ignore = 前几次按下界面不关; listFails = list 一直读不到; actError = 按的时候报错
function fake({ ignore = 0, listFails = false, actError = null, neverCloses = false } = {}) {
  let open = true, presses = 0;
  const calls = [];
  const call = async (cmd, args) => {
    calls.push(cmd);
    if (cmd === 'list') return listFails ? { ok: false, error: { code: 'TIMEOUT', message: '没回' } } : { ok: true, result: { open: open ? [{ kind: 'permission', title: T }] : [] } };
    if (cmd === 'act') {
      if (actError) return { ok: false, error: actError };
      presses++;
      if (!open) return { ok: false, error: { code: 'NOT_FOUND', message: '现在没有 permission 类的浏览器界面' } };
      if (!neverCloses && presses > ignore) open = false;
      return { ok: true, result: { kind: 'permission', title: T, pressed: args.action === 'permission_allow' ? 'Allow' : 'Block' } };
    }
  };
  return { call, calls, presses: () => presses };
}
const opts = (f) => ({ call: f.call, polls: 3, every: 1 });

test('按下后界面没了 → 成功, 只按一次', async () => {
  const f = fake();
  const r = await pressAndVerify(1, 'permission_allow', opts(f));
  assert.equal(r.ok, true); assert.equal(r.result.pressed, 'Allow'); assert.equal(r.result.attempts, 1); assert.equal(f.presses(), 1);
});

test('第一次按下没响应(动画中) → 再按一次, 成功并说明按了两次', async () => {
  const f = fake({ ignore: 1 });
  const r = await pressAndVerify(1, 'permission_allow', opts(f));
  assert.equal(r.ok, true); assert.equal(r.result.attempts, 2); assert.equal(f.presses(), 2);
});

test('按两次界面都还在 → INPUT_NOT_DELIVERED, 不报成功, 不按第三次', async () => {
  const f = fake({ neverCloses: true });
  const r = await pressAndVerify(1, 'permission_allow', opts(f));
  assert.equal(r.ok, false); assert.equal(r.error.code, 'INPUT_NOT_DELIVERED'); assert.match(r.error.message, /两次/); assert.equal(f.presses(), 2);
});

test('核对时读不到界面列表 → 不能当成「界面没了」, 报 INPUT_NOT_DELIVERED, 也不重按', async () => {
  const f = fake({ listFails: true, neverCloses: true });
  const r = await pressAndVerify(1, 'permission_allow', opts(f));
  assert.equal(r.ok, false); assert.equal(r.error.code, 'INPUT_NOT_DELIVERED'); assert.match(r.error.message, /没法确认/); assert.equal(f.presses(), 1);
});

test('按的时候就报错(没有界面 / 没找到按钮) → 原样返回, 不核对', async () => {
  const f = fake({ actError: { code: 'NOT_FOUND', message: '现在没有 permission 类的浏览器界面' } });
  const r = await pressAndVerify(1, 'permission_block', opts(f));
  assert.deepEqual(r, { ok: false, error: { code: 'NOT_FOUND', message: '现在没有 permission 类的浏览器界面' } });
  assert.deepEqual(f.calls, ['act']);
});
