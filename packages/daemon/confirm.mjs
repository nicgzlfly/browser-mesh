// 升权操作的人工确认: 纯 cli / 弹出页 / 状态页发起都不能单独生效, 必须有人在对话框里点「批准」
// 对话框由平台层弹(platform/*.mjs): 每个平台报告自己的方式是不是 agent 点不到的; 点得到的(如 Linux X11 / 没有 Windows Hello)
// 默认拒绝, 宿主在 config.confirmFallback 设成 "dialog" 才用普通对话框(风险见 docs/security.md)
// 一次只弹一个(排队), 缺省按钮是「拒绝」, 超时 / 被关掉 / 出错一律当拒绝
import { IS_DEFAULT_HOME, HOME } from './config.mjs';
import { platform } from './platform/index.mjs';

// 只给 e2e/isolated.sh 用: 隔离的测试 daemon(BM_HOME 不是正式目录)里自动批准, 正式 daemon 永远不认这个开关
const AUTO = process.env.BM_TEST_AUTOCONFIRM === '1' && !IS_DEFAULT_HOME;
if (process.env.BM_TEST_AUTOCONFIRM === '1') console.log(new Date().toISOString(), AUTO ? `[confirm] 测试模式: 自动批准(BM_HOME=${HOME})` : '[confirm] 忽略 BM_TEST_AUTOCONFIRM: 正式 BM_HOME 不允许自动批准');

let queue = Promise.resolve();

// 能不能弹: 弹不出 / 其他程序能代点且宿主没明确接受 → 返回拒绝原因
export function gateRefusal(mode, fallback) {
  if (!mode.available) return `本机弹不出确认框: ${mode.how}`;
  if (!mode.agentProof && fallback !== 'dialog') return `${mode.how}; 这种对话框本机其他程序能代点, 默认不用。确需使用请在 config.json 设 "confirmFallback": "dialog"(风险见 docs/security.md)`;
  return null;
}

export function confirmHuman(title, detail, TIMEOUT_S = 120, { fallback = null } = {}) {
  if (AUTO) return Promise.resolve({ ok: true, ms: 0, auto: true });
  const refused = gateRefusal(platform.confirmMode(), fallback);
  if (refused) return Promise.resolve({ ok: false, why: refused, ms: 0 });
  const run = async () => {
    const t0 = Date.now();
    const r = await platform.confirm(title, detail, TIMEOUT_S, { fallback });
    return { ...r, ms: Date.now() - t0 };
  };
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}
