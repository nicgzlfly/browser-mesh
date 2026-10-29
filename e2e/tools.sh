#!/bin/bash
# 全工具回归: 经 CLI → ctl.sock → daemon → 扩展, 在 e2e/fixtures/form.html 上逐个跑
# 前置: daemon 在跑、测试实例已连上(scripts/dev-chrome.sh start)、node e2e/serve.mjs
cd "$(dirname "$0")/../packages/daemon"
U=http://127.0.0.1:47899/form.html
c() { echo "▶ $1 $2"; node cli.mjs call "$@" 2>&1 | sed 's/^/    /'; }
ref() { node cli.mjs call find "{\"text\":\"$1\"}" | grep -o 'ref=e[0-9]*' | head -1 | cut -d= -f2; }

c tab_new "{\"url\":\"$U\"}"
c snapshot '{"max_chars":1500}'
NAME=$(ref 姓名); PW=$(ref 密码); AG=$(ref checkbox); CITY=$(ref combobox)
echo "refs: name=$NAME pw=$PW agree=$AG city=$CITY"
c fill_form "{\"fields\":[{\"ref\":\"$NAME\",\"value\":\"张三\"},{\"ref\":\"$PW\",\"value\":\"s3cret!\"},{\"ref\":\"$AG\",\"value\":true},{\"ref\":\"$CITY\",\"value\":\"上海\"}]}"
c click "{\"ref\":\"$(ref 提交)\"}"
c evaluate '{"expression":"out.textContent"}'

c click "{\"ref\":\"$(ref '弹 alert')\"}"
c snapshot '{"interactive_only":true}'          # 对话框弹着 → 应立刻报 DIALOG_OPEN, 不能挂 60s
c console_logs '{}'                               # 只读缓冲, 对话框弹着也能用
c handle_dialog '{}'
c click "{\"ref\":\"$(ref '弹 confirm')\"}"
c handle_dialog '{"accept":false}'
c click "{\"ref\":\"$(ref '弹 prompt')\"}"
c handle_dialog '{"prompt_text":"李四"}'
c evaluate '{"expression":"res.textContent"}'
c handle_dialog '{}'                              # 没有对话框 → 应报错

c click "{\"ref\":\"$(ref '打 console')\"}"
sleep 0.5
c console_logs '{}'

c evaluate '{"expression":"document.activeElement.blur(), 1"}'
c press_key '{"key":"a"}'
c press_key '{"key":"Shift+b"}'
c press_key '{"key":"Escape"}'
c evaluate '{"expression":"keys.textContent"}'
NAME=$(ref 姓名)
c type "{\"ref\":\"$NAME\",\"text\":\"全选测试\",\"clear\":true}"
c press_key '{"key":"Meta+a"}'
c evaluate '{"expression":"[document.activeElement.selectionStart, document.activeElement.selectionEnd, document.activeElement.value]"}'

c scroll '{}'
c scroll '{"delta_y":-200}'
c find '{"selector":"button","limit":3}'
H1=$(node cli.mjs call find '{"selector":"h1"}' | grep -o 'ref=e[0-9]*' | cut -d= -f2)
c get_text "{\"ref\":\"$H1\"}"
c screenshot '{"format":"jpeg","quality":60}'
c screenshot '{"full_page":true,"format":"jpeg","quality":40}'

c navigate '{"url":"http://127.0.0.1:47899/form.html#anchor"}'
c navigate '{"url":"https://example.com/"}'
c go_back '{}'
c go_forward '{}'
c reload '{}'
c tabs_list '{}'
c click '{"ref":"e999"}'                          # 过期 ref → BAD_REF
c navigate '{"url":"chrome://version"}'          # chrome:// → 应报错
c tab_close '{}'
c tabs_list '{}'
c nosuchtool '{}'
