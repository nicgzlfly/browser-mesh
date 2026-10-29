// 路径全部在仓库外的固定位置(按平台, 见 platform/); BM_HOME 可覆盖(测试用)
import path from 'node:path';
import fs from 'node:fs';
import { platform } from './platform/index.mjs';

export const DEFAULT_HOME = platform.dirs.home;
export const HOME = process.env.BM_HOME || DEFAULT_HOME;
export const IS_DEFAULT_HOME = path.resolve(HOME) === path.resolve(DEFAULT_HOME);
export const RUN = path.join(HOME, 'run');
export const EXT_SOCK = platform.ipcPath(RUN, 'ext');   // nm-stub ↔ daemon(macOS / Linux: run/ext.sock; Windows: 命名管道)
export const CTL_SOCK = platform.ipcPath(RUN, 'ctl');   // mcp-stdio / cli ↔ daemon
export const UI_SOCK = platform.ipcPath(RUN, 'ui');     // daemon → UI 助手(只认 daemon: 按 DAEMON_PID_FILE 和命令行核对)
export const DAEMON_PID_FILE = path.join(RUN, 'daemon.pid');
export const DB = path.join(HOME, 'audit.db');
export const ESTOP_FILE = path.join(HOME, 'estop.json');
export const CONFIG_FILE = path.join(HOME, 'config.json');
export const INSTALL_FILE = path.join(HOME, 'install.json'); // 安装器写: { nmHost, label, node, repo }
export const USER_PRESETS = path.join(HOME, 'presets');      // 用户自定义站点预设, 同名覆盖内置的

let install = {};
try { install = JSON.parse(fs.readFileSync(INSTALL_FILE, 'utf8')); } catch {}
export const INSTALL = install;
export const LOGS = process.env.BM_LOGS || platform.dirs.logs;

export function ensureDirs() { for (const d of [HOME, RUN, LOGS]) fs.mkdirSync(d, { recursive: true }); }
