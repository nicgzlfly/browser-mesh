// 宿主平台层: 托管 / NM 注册 / 人工确认框 / 剪贴板 / 整屏截图 / 浏览器路径 / 进程查询 / 本机通道, 各平台一套实现
// 约束(三平台一致): 不导出「点任意坐标 / 任意 UI 元素」的接口; 不提供读凭据存储的接口;
// 确认框报告自己是不是 agent 点不到的(confirmMode().agentProof), 点得到的默认不用(confirm.mjs 判)
import os from 'node:os';
import { execFile } from 'node:child_process';

const SUPPORTED = ['darwin', 'linux', 'win32'];

// 跑一个外部命令拿 stdout(Buffer); input 写进 stdin
export function run(bin, args, { input, env, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = execFile(bin, args, { env, timeout, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer', windowsHide: true },
      (err, stdout, stderr) => (err ? reject(Object.assign(new Error((stderr?.length ? String(stderr) : err.message).trim()), { code: err.code, stdout })) : resolve(stdout)));
    if (input != null) p.stdin.end(input);
  });
}

// deps 只给测试注入(mock 的 run / env / home), 正式运行用缺省
export async function loadPlatform(name = process.platform, deps = {}) {
  if (!SUPPORTED.includes(name)) throw new Error(`宿主不支持这个平台: ${name}(支持 macOS / Linux / Windows)`);
  const make = (await import(`./${name}.mjs`)).default;
  return make({ env: process.env, home: os.homedir(), run, ...deps });
}

export const platform = SUPPORTED.includes(process.platform) ? await loadPlatform() : null;
