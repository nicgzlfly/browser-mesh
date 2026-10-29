// Native Messaging host stub: Chrome 每次 connectNative 拉起一个, 生命周期跟着 Chrome 走
// 只做两件事: stdio(Chrome) ↔ 本机通道(daemon; unix socket / Windows 命名管道) 透传帧; daemon→Chrome 方向拦下 ≥1MB 的帧(超了 Chrome 会断端口杀我们)
// daemon 不在 → 每秒重试; daemon 断开 → 退出, 让扩展重连时拉起新 stub
import net from 'node:net';
import fs from 'node:fs';
import { EXT_SOCK, LOGS } from './config.mjs';
import { platform } from './platform/index.mjs';
import { NM_HARD_LIMIT, encodeFrame } from '../protocol/index.mjs';

const log = (s) => { try { fs.appendFileSync(`${LOGS}/nm-stub.log`, `${new Date().toISOString()} [${process.pid}] ${s}\n`); } catch {} };
// Chrome 主进程 PID: macOS / Linux 的包装脚本是 exec, 就是父进程; Windows 的 .cmd 包装多一层 cmd.exe, 要再往上找一层
const CHROME_PID = platform.chromePidOfStub();
log(`start origin=${process.argv[2] || ''} ppid=${process.ppid} chrome=${CHROME_PID}`);

let sock = null; const pending = [];
process.stdin.on('data', (d) => { if (sock) sock.write(d); else pending.push(d); });
process.stdin.on('end', () => { log('chrome closed stdin'); process.exit(0); });

function connect() {
  const s = net.connect(EXT_SOCK);
  s.on('connect', () => {
    sock = s; log('daemon connected');
    // 先报父进程(= Chrome 主进程)PID, daemon 据此认出这是哪个浏览器实例
    s.write(encodeFrame({ type: 'stub_hello', ppid: CHROME_PID, pid: process.pid }, Buffer));
    for (const d of pending.splice(0)) s.write(d);
  });
  s.on('error', () => { if (!sock) setTimeout(connect, 1000); });
  s.on('close', () => { if (sock) { log('daemon gone, exit'); process.exit(0); } });
  let buf = Buffer.alloc(0);
  s.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4) {
      const n = buf.readUInt32LE(0);
      if (buf.length < 4 + n) break;
      const frame = buf.subarray(0, 4 + n); buf = buf.subarray(4 + n);
      if (n >= NM_HARD_LIMIT) {
        log(`drop oversize frame ${n}B`);
        s.write(encodeFrame({ type: 'stub_error', code: 'TOO_LARGE', bytes: n, head: frame.subarray(4, 200).toString() }, Buffer));
        continue;
      }
      process.stdout.write(frame);
    }
  });
}
connect();
