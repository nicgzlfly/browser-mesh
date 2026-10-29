#!/bin/bash
# 卸载 --purge 的目标核对(codex 审查 #11)。全部在临时目录里跑, HOME 指向临时目录, label / NM host 用不存在的名字, 不碰真实安装
# 危险用例(/、用户目录、包含仓库的目录)里 PATH 上的 rm 换成只记录不删除的桩: 就算核对有漏洞也什么都删不掉
set -uo pipefail
cd "$(dirname "$0")/.."
REPO=$PWD
T=$(mktemp -d /tmp/bm-purge-test-XXXX)
export HOME="$T/home" BM_LABEL=dev.browsermesh.e2e-nonexistent BM_NM_HOST=dev.browsermesh.e2enonexistent
mkdir -p "$HOME" "$T/stub"
printf '#!/bin/sh\necho "STUB-RM $*" >> "%s/rm.log"\n' "$T" > "$T/stub/rm"; chmod +x "$T/stub/rm"
SAFE_PATH="$T/stub:/usr/bin:/bin"
pass=0; fail=0
check() { if eval "$2"; then pass=$((pass+1)); echo "  ✔ $1"; else fail=$((fail+1)); echo "  ✘ $1"; fi; }
run() { BM_HOME="$1" PATH="${3:-$PATH}" bash scripts/uninstall.sh --purge $2 < /dev/null > "$T/out" 2>&1; echo $?; }

echo "== 危险目标一律拒绝, 且在任何卸载动作之前"
for target in / "$HOME" "$T" "$REPO" "$(dirname "$REPO")"; do
  rc=$(run "$target" --yes "$SAFE_PATH")
  check "BM_HOME=$target → 拒绝" "[ $rc -ne 0 ] && grep -q '拒绝删除' '$T/out' && ! grep -q '停止 LaunchAgent\|删除 NM' '$T/out'"
done
check "以上用例里 rm 一次都没被调用" "[ ! -f '$T/rm.log' ]"

echo "== 没有安装标识的目录拒绝删"
mkdir -p "$T/nomarker"; echo keep > "$T/nomarker/important.txt"
rc=$(run "$T/nomarker" --yes)
check "拒绝, 文件还在" "[ $rc -ne 0 ] && [ -f '$T/nomarker/important.txt' ] && grep -q '安装标识' '$T/out'"

echo "== 符号链接指向用户目录 → 按真实路径判断, 拒绝"
ln -s "$HOME" "$T/link-to-home"
rc=$(run "$T/link-to-home" --yes "$SAFE_PATH")
check "拒绝" "[ $rc -ne 0 ] && grep -q '拒绝删除' '$T/out'"

echo "== 正常的数据目录"
mkdir -p "$HOME/bmdata"; echo '{"label":"dev.browsermesh.e2e-nonexistent"}' > "$HOME/bmdata/install.json"
rc=$(run "$HOME/bmdata" "")
check "非交互且没加 --yes → 拒绝, 目录还在" "[ $rc -ne 0 ] && [ -d '$HOME/bmdata' ] && grep -q -- '--yes' '$T/out'"
rc=$(run "$HOME/bmdata" --yes)
check "加 --yes → 显示目标并删除" "[ $rc -eq 0 ] && [ ! -e '$HOME/bmdata' ] && grep -q '将删除数据目录' '$T/out'"

echo; echo "结果: $pass 通过, $fail 失败"
/bin/rm -rf "$T"
[ $fail -eq 0 ]
