#!/usr/bin/env node
// bm CLI: status | stop(急停) | resume | audit [n] | call <tool> [json] | mode <id> | config [key value] | nodes | node-rm <id>
import { ctl, closeCtl } from './ctl-client.mjs';

import fs from 'node:fs';
const [cmd = 'status', a1, a2, a3] = process.argv.slice(2);
let r;
if (cmd === 'status') r = await ctl({ op: 'status' });
else if (cmd === 'stop') r = await ctl({ op: 'stop', by: 'cli' });
else if (cmd === 'resume') r = await ctl({ op: 'resume', by: 'cli' });
else if (cmd === 'audit') r = await ctl({ op: 'audit', limit: Number(a1) || 20 });
else if (cmd === 'call') r = await ctl({ op: 'tool', name: a1, args: a2 ? JSON.parse(a2) : {}, controller: 'cli' });
else if (cmd === 'config') r = await ctl({ op: 'config', key: a1, value: a2, by: 'cli' });
else if (cmd === 'mode') r = await ctl({ op: 'config', key: 'mode', value: a1 || 'auto', by: 'cli' });
else if (cmd === 'grants') r = await ctl({ op: 'grants', all: a1 === '--all' });
else if (cmd === 'approve' || cmd === 'deny') r = await ctl({ op: 'decide', target: a1, approve: cmd === 'approve', by: 'cli' });
else if (cmd === 'grant') r = await ctl({ op: 'grant', spec: JSON.parse(a1), by: 'cli' }); // '{"controller":"mcp-http","scopes":["browser_admin"],"validity_type":"standing","approval":"pre_approved"}'
else if (cmd === 'revoke') r = await ctl({ op: 'revoke', target: a1, reason: a2, by: 'cli' });
else if (cmd === 'site-add') r = await ctl({ op: 'site_add', pattern: a1, policy: a2, note: a3 });
else if (cmd === 'site-rm') r = await ctl({ op: 'site_rm', target: a1 });
else if (cmd === 'nodes') r = await ctl({ op: 'nodes' });
else if (cmd === 'policy-export') r = await ctl({ op: 'policy_export' });
else if (cmd === 'quiet') r = await ctl({ op: 'quiet', browser: a1, by: 'cli' });
else if (cmd === 'ui-status') r = await ctl({ op: 'ui_status', pid: a1 });
else if (cmd === 'support-open') r = await ctl({ op: 'support_open', method: a1 || 'upnp', public: a2 });
else if (cmd === 'support-join') r = await ctl({ op: 'support_join', code: a1, name: a2 });
else if (cmd === 'support-status') r = await ctl({ op: 'support_status' });
else if (cmd === 'support-end') r = await ctl({ op: 'support_end', target: a1 });
else if (cmd === 'support-close') r = await ctl({ op: 'support_close' });
else if (cmd === 'node-rm') r = await ctl({ op: 'node_rm', target: a1, by: 'cli' });
else { console.error('用法: cli.mjs status | stop | resume | audit [n] | call <tool> [json] [截图保存路径] | mode <auto|daily|dedicated|...> | config [key value] | grants [--all] | approve|deny <id> | grant <json> | revoke <id> [原因] | site-add <pattern> <allow|read_only|deny> [备注] | site-rm <id> | nodes | node-rm <StableID> | policy-export <目录> | support-open [upnp|natpmp|lan|local|external] | support-join <配对码> [名字] | support-status | support-end <id> | support-close'); process.exit(2); }

if (cmd === 'grants' && r.ok) {
  const { grants, pending, sites } = r.result;
  console.log(`授权 ${grants.length} 条:`);
  for (const g of grants) console.log(`  ${g.grant_id} ${g.controller_kind}:${g.controller_device}/${g.controller_agent} [${JSON.parse(g.scopes).join(',')}] ${g.validity_type}${g.expires_at ? ' 至 ' + g.expires_at : ''}${g.session_id ? ' 会话 ' + g.session_id : ''} approval=${g.approval}${g.revoked_at ? ' 已撤销(' + g.revoke_reason + ')' : ''}`);
  console.log(`待审批 ${pending.length} 条:`);
  for (const p of pending) console.log(`  ${p.id} ${p.controller} [${p.scopes.join(',')}] ${p.validity} ${p.reason || ''}`);
  console.log(`站点规则 ${sites.length} 条(read_only ${sites.filter((x) => x.policy === 'read_only').length} / deny ${sites.filter((x) => x.policy === 'deny').length} / allow ${sites.filter((x) => x.policy === 'allow').length})`);
  console.log('站点预设(cli.mjs config sitePresets a,b 启用):');
  for (const [k, v] of Object.entries(r.result.presets || {})) console.log(`  ${v.enabled ? '[启用]' : '[ -- ]'} ${k.padEnd(14)} ${v.rules} 条 · ${v.description}`);
} else if (cmd === 'policy-export' && r.ok) {
  // 只把文件写到你指定的目录, 不碰系统位置; 安装方法见目录里的 APPLY.txt
  if (!a1) { console.error('用法: cli.mjs policy-export <输出目录>'); process.exit(2); }
  fs.mkdirSync(a1, { recursive: true });
  for (const [f, body] of Object.entries(r.result.files)) fs.writeFileSync(`${a1}/${f}`, body);
  console.log(`暂存的企业策略 ${Object.keys(r.result.policies).length} 条已导出到 ${a1}:\n  ${Object.keys(r.result.files).join('\n  ')}\n没有写入系统; 安装方法见 APPLY.txt`);
} else if (cmd === 'support-open' && r.ok && r.result.relay.method === 'auto') {
  console.log(`中继已开, 连接码(整串发给被支援方, 让对方粘贴到扩展的「远程支援」页):\n\n${r.result.relay.address}\n\n里面的候选地址(对方按顺序逐个试):\n${r.result.relay.candidates.map((c) => `  ${c.k.padEnd(8)} ${c.u}`).join('\n')}${r.result.relay.note ? `\n注意: ${r.result.relay.note}` : ''}\n然后把对方屏幕上的 6 位配对码告诉你, 执行 support-join <配对码>; 对方连上后没用上的地址会自动关闭`);
} else if (cmd === 'support-open' && r.ok) {
  console.log(`中继已开: ${r.result.relay.address}${r.result.relay.lease ? `(端口映射租期 ${r.result.relay.lease}s)` : ''}\n把这个地址告诉被支援方, 让对方在扩展里「远程支援」页填进去, 再把对方屏幕上的 6 位配对码告诉你, 执行 support-join <配对码>\n10 分钟没有会话会自动关闭; 结束后执行 support-close`);
} else if (cmd === 'support-join' && r.ok) {
  console.log(`已配对, 会话 support:${r.result.id}\n校验码: ${r.result.sas}\n请和对方核对: 对方扩展里显示的校验码必须一模一样, 不一样说明连接被人截了, 立即让对方点「拒绝」。\n对方点「允许」之后, agent 用 node=support:${r.result.id} 调用工具`);
} else if (cmd === 'nodes' && r.ok) {
  const p = r.result.peer;
  console.log(`peer 端口: ${p.listening || p.error} · tailscale: ${p.tailscale || '未找到'} · 连入 ${p.inbound} / 连出 ${p.outbound}`);
  console.log(`已接入节点 ${r.result.nodes.length} 个:`);
  for (const n of r.result.nodes) console.log(`  ${n.stable_id} ${n.name} ${n.user || ''} 接入于 ${n.added_at} 最近 ${n.last_seen || '-'}`);
} else if (cmd === 'quiet' && r.ok) {
  console.log(r.result.text);
} else if (cmd === 'audit' && r.ok) {
  for (const x of r.result.reverse()) console.log(`${x.ts.slice(11, 19)} ${x.kind.padEnd(5)} ${String(x.controller).padEnd(22)}${x.node && x.node !== 'local' ? ` →${x.node}` : ''} ${String(x.tool).padEnd(13)} ${x.ok == null ? '  ' : x.ok ? 'ok' : 'NG'} ${x.error_code || ''} ${x.args || ''} ${x.url || ''} ${x.ms ?? ''}ms`);
} else if (cmd === 'call' && r.ok) {
  if (r.result.text) console.log(r.result.text);
  if (r.result.image) {
    if (a3) fs.writeFileSync(a3, Buffer.from(r.result.image.data, 'base64'));
    console.log(`[image ${r.result.image.mime} ${r.result.image.data.length} base64 chars${a3 ? ` → ${a3}` : ''}]`);
  }
} else console.log(JSON.stringify(r, null, 2));
closeCtl();
process.exit(r.ok ? 0 : 1);
