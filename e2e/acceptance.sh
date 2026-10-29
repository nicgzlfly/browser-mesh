#!/bin/bash
# M1 验收: 本机 Claude Code 经 MCP(stdio 或 http)在测试 profile 中「打开网页 → 搜索 → 读取结果」
# 用法: e2e/acceptance.sh stdio|http|httptest [m2|m3]   → 调用记录写 e2e/runs/acceptance-<mode>[-m2].jsonl
#   m2: 浏览器关闭状态下由 agent 启动专用 profile 并继续任务, 且读到重启前留下的登录态(spec M2 验收)
#   m3: 未授权 scope 被拒 + agent 能看懂错误并申请授权(spec M3 验收); httptest = isolated.sh 起的测试 daemon(47811)
cd "$(dirname "$0")/.."
MODE=${1:-stdio}
CASE=${2:-m1}
NODE=$(command -v node)
# stdio 配置含本机绝对路径, 不进仓库: 运行时生成到 .dev-run/
if [ "$MODE" = stdio ]; then
  mkdir -p .dev-run
  CFG=.dev-run/mcp-stdio.json
  "$NODE" -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ mcpServers: { "browser-mesh": { command: process.argv[2], args: [process.argv[3]], env: { BM_CONTROLLER: "claude-code-e2e" } } } }, null, 2))' "$CFG" "$NODE" "$PWD/packages/daemon/mcp-stdio.mjs"
else
  CFG=e2e/mcp-$MODE.json
fi
SRV=$("$NODE" -p "Object.keys(require('./$CFG').mcpServers)[0]")
if [ "$CASE" = m3 ]; then
  PROMPT="只用 $SRV 的工具完成: 查一下浏览器实例的状态(browser_status)并告诉我结果。如果被拒绝, 说明拒绝的原因和你下一步该怎么做; 如果需要申请授权就申请, 但最多只等 20 秒。"
  OUT="e2e/runs/acceptance-$MODE-m3"
elif [ "$CASE" = m2 ]; then
  PROMPT="只用 $SRV 的工具完成: 在专用 profile 浏览器里打开 http://127.0.0.1:47899/me , 告诉我页面显示的登录状态和用户名。"
  OUT="e2e/runs/acceptance-$MODE-m2"
else
  PROMPT="只用 $SRV 的工具完成: 新开一个 tab 打开 https://en.wikipedia.org/wiki/Main_Page , 在页面的搜索框里搜索 Model Context Protocol 并回车, 进入结果页后读取正文, 最后用三句中文概括这个页面讲了什么, 并说明最终页面的 URL。"
  OUT="e2e/runs/acceptance-$MODE"
fi
claude -p --strict-mcp-config --mcp-config "$CFG" --allowedTools "mcp__$SRV" --output-format stream-json --verbose "$PROMPT" \
  > "$OUT.jsonl" 2> "$OUT.err"
echo "claude exit=$?"
/usr/bin/python3 - "$OUT" "$SRV" <<'PY'
import json, sys
out, srv = sys.argv[1], sys.argv[2]
for l in open(f'{out}.jsonl'):
    d = json.loads(l)
    if d.get('type') == 'assistant':
        for c in d['message']['content']:
            if c['type'] == 'tool_use': print('CALL', c['name'].replace(f'mcp__{srv}__', ''), json.dumps(c['input'], ensure_ascii=False)[:150])
    elif d.get('type') == 'user':
        for c in d['message']['content']:
            if c.get('type') == 'tool_result':
                cc = c['content']
                t = ' '.join(x.get('text', '[%s]' % x.get('type')) for x in cc) if isinstance(cc, list) else str(cc)
                print('  →', ('ERR ' if c.get('is_error') else '') + t[:150].replace('\n', ' | '))
    elif d.get('type') == 'result':
        print('\nRESULT:', d.get('result'), '\nturns', d.get('num_turns'), 'duration_ms', d.get('duration_ms'), 'is_error', d.get('is_error'))
PY
