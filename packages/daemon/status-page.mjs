// 本地状态页(顶替菜单栏 App): 连接状态 + 最近审计; 急停走 CLI 或扩展角标
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function statusPage(st, rows, az = {}) {
  const pend = (az.pending || []).map((p) => `<tr><td>${esc(p.id)}</td><td>${esc(p.controller)}</td><td>${esc(p.scopes.join(', '))}</td><td>${esc(p.validity)}</td><td>${esc(p.reason)}</td>
    <td><form method="post" action="/decide" style="display:inline"><input type="hidden" name="token" value="${esc(az.token)}"><input type="hidden" name="target" value="${esc(p.id)}"><button name="approve" value="1">批准</button> <button name="approve" value="0">拒绝</button></form></td></tr>`).join('');
  const grants = (az.grants || []).map((g) => `<tr><td>${esc(g.grant_id)}</td><td>${esc(g.controller_kind === 'tailnet' ? `tailnet:${az.nodeName?.(g.controller_device) || g.controller_device}/${g.controller_agent}` : `${g.controller_kind}:${g.controller_agent}`)}</td><td>${esc(JSON.parse(g.scopes).join(', '))}</td><td>${esc(g.validity_type)}${g.expires_at ? ` 至 ${esc(g.expires_at.slice(0, 16))}` : ''}${g.session_id ? ` · ${esc(g.session_id)}` : ''}</td><td>${esc(g.approval)}</td>
    <td><form method="post" action="/revoke" style="display:inline"><input type="hidden" name="token" value="${esc(az.token)}"><input type="hidden" name="target" value="${esc(g.grant_id)}"><button>撤销</button></form></td></tr>`).join('');
  const tr = rows.map((r) => `<tr class="${r.ok === 0 ? 'bad' : r.kind === 'event' ? 'ev' : ''}"><td>${esc(r.ts.slice(11, 19))}</td><td>${esc(r.controller)}</td><td>${esc(r.tool)}</td><td>${esc(r.scope)}</td><td class="mono">${esc(r.args)}</td><td>${esc(r.url)}</td><td>${r.ok == null ? '' : r.ok ? 'ok' : esc(r.error_code)}</td><td>${esc(r.result)}</td><td>${r.ms ?? ''}</td></tr>`).join('');
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="5"><title>Browser Mesh</title>
<style>
:root{--bg:#fff;--fg:#1c1c1c;--mute:#777;--line:#e5e5e5;--bad:#fff0f0;--ev:#fffbe6}
@media (prefers-color-scheme:dark){:root{--bg:#161616;--fg:#eee;--mute:#999;--line:#333;--bad:#3a1d1d;--ev:#3a331a}}
body{background:var(--bg);color:var(--fg);font:13px/1.5 -apple-system,"PingFang SC",sans-serif;margin:16px}
.pill{display:inline-block;padding:2px 10px;border-radius:99px;font-weight:600}
.on{background:#2b8a3e;color:#fff}.off{background:#888;color:#fff}.stop{background:#c92a2a;color:#fff}
table{border-collapse:collapse;width:100%;margin-top:12px}td,th{border-bottom:1px solid var(--line);padding:4px 6px;text-align:left;vertical-align:top}
th{color:var(--mute);font-weight:500}.mono{font-family:ui-monospace,monospace;font-size:12px;max-width:320px;word-break:break-all}
tr.bad{background:var(--bad)}tr.ev{background:var(--ev)}.mute{color:var(--mute)}
</style>
<h2>Browser Mesh <span class="mute">${esc(st.version)}</span></h2>
<p>浏览器: ${st.browsers.length ? st.browsers.map((b) => `<span class="pill on">${esc(b.id)}</span> <span class="mute">pid ${esc(b.pid)} · ${esc(b.ua?.match(/Chrome\/[\d.]+/)?.[0])} · 自 ${esc(b.since)}</span>`).join(' &nbsp; ') : '<span class="pill off">未连接</span>'}
 &nbsp; 模式: <b>${esc(st.mode)}</b> &nbsp; 日常 Chrome 启停: ${st.allowDailyLifecycle ? '<b>已开启</b>' : '未开启'}
 &nbsp; 状态: ${st.stopped ? `<span class="pill stop">已急停 · ${esc(st.stoppedBy)}</span>` : '<span class="pill on">运行中</span>'}
 &nbsp; 组网: ${st.peer?.listening ? `peer ${esc(st.peer.listening)} · 连入 ${st.peer.inbound} / 连出 ${st.peer.outbound}` : `<span class="mute">${esc(st.peer?.error || '未启用')}</span>`}
 &nbsp; <span class="mute">daemon 启动于 ${esc(st.startedAt)} · 进行中调用 ${st.pendingCalls}</span></p>
<p class="mute">急停: <code>node packages/daemon/cli.mjs stop</code> 或扩展弹出页「断开全部」 · 恢复: <code>cli.mjs resume</code>(会弹 macOS 对话框, 要人点「批准」)</p>
${az.msg ? `<p><b>${esc(az.msg)}</b></p>` : ''}
<h3>待审批 ${(az.pending || []).length}</h3><p class="mute">批准会再弹一个 macOS 对话框, 要人点「批准」才生效</p>
<table><tr><th>id</th><th>控制方</th><th>scope</th><th>时效</th><th>理由</th><th></th></tr>${pend || '<tr><td colspan="6" class="mute">无</td></tr>'}</table>
<h3>有效授权 ${(az.grants || []).length}</h3>
<table><tr><th>id</th><th>控制方</th><th>scope</th><th>时效</th><th>approval</th><th></th></tr>${grants}</table>
<h3>最近审计</h3>
<table><tr><th>时间</th><th>控制方</th><th>工具/事件</th><th>scope</th><th>参数</th><th>URL</th><th>结果</th><th>摘要</th><th>ms</th></tr>${tr}</table>`;
}
