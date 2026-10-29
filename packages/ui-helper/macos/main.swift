// Browser Mesh UI 助手(macOS): 操作 Chrome 自身的界面(保存密码气泡、自动填充下拉、危险下载确认、打印框……)
// 网页里的东西 CDP 碰得到, 这些在浏览器外壳上, 只能经系统辅助功能(AX)。辅助功能授权只给这个程序, 不给 node:
// 机器上所有 agent 都是 node, 给 node 授权 = 任何 agent 都能代点 Browser Mesh 的确认框
//
// 约束(写死, 不可配置):
//   1. 只收 daemon 发来的指令: unix socket(600) + 每个连接核对对方 PID = daemon 的 PID、可执行文件是 node、命令行带 daemon.mjs
//   2. 只操作 Chrome 系列进程(按 bundle id): Browser Mesh 自己的确认框(osascript)、系统设置、钥匙串等一律碰不到
//   3. 只有语义化命令, 没有「点任意坐标 / 任意元素」; 不读任何输入框的值, 密码框连存在都只报类型
//
// 用法: BrowserMeshUIHelper --check                       只查授权(不弹系统授权框)
//       BrowserMeshUIHelper --serve <sock> --daemon-pid-file <f> --daemon-script <daemon.mjs> [--pid-file <f>]
// 辅助功能授权按「负责进程」算: 要由 launchd(LaunchAgent)或 open(LaunchServices)启动, 不能当 node 的子进程, 否则算到父进程头上
import AppKit
import ApplicationServices
import Darwin

let VERSION = "0.2.0" // 0.2.0: 空标题回退到描述、定位权限的新样式按钮、显示密码永不按、打印窗口可诊断
let CHROME_BUNDLES: Set<String> = ["com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev", "com.google.Chrome.canary", "com.google.chrome.for.testing", "org.chromium.Chromium"]

func trusted() -> Bool {
  // 只查不申请: prompt=false 不会弹系统授权框
  AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: false] as CFDictionary)
}

// ---------- 调用方核对 ----------
func peerPid(_ fd: Int32) -> pid_t {
  var pid: pid_t = 0
  var len = socklen_t(MemoryLayout<pid_t>.size)
  return getsockopt(fd, 0 /* SOL_LOCAL */, 0x002 /* LOCAL_PEERPID */, &pid, &len) == 0 ? pid : -1
}
func execPath(_ pid: pid_t) -> String? {
  var buf = [CChar](repeating: 0, count: 4096)
  return proc_pidpath(pid, &buf, UInt32(buf.count)) > 0 ? String(cString: buf) : nil
}
func procArgs(_ pid: pid_t) -> [String] {
  var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
  var size = 0
  guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > 0 else { return [] }
  var buf = [UInt8](repeating: 0, count: size)
  guard sysctl(&mib, 3, &buf, &size, nil, 0) == 0, size > 4 else { return [] }
  let argc = buf.withUnsafeBytes { $0.load(as: Int32.self) }
  var parts: [String] = []; var cur: [UInt8] = []
  for b in buf[4..<size] { if b == 0 { if !cur.isEmpty { parts.append(String(decoding: cur, as: UTF8.self)); cur = [] } } else { cur.append(b) } }
  // parts[0] 是可执行路径, 之后 argc 个是参数
  return Array(parts.dropFirst().prefix(Int(argc)))
}
// 对方进程的当前目录: 命令行里的相对路径要按它解析(daemon 可能是在仓库目录下用相对路径启动的)
func procCwd(_ pid: pid_t) -> String? {
  var info = proc_vnodepathinfo()
  let n = proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &info, Int32(MemoryLayout<proc_vnodepathinfo>.size))
  guard n == Int32(MemoryLayout<proc_vnodepathinfo>.size) else { return nil }
  return withUnsafePointer(to: &info.pvi_cdir.vip_path) { $0.withMemoryRebound(to: CChar.self, capacity: Int(MAXPATHLEN)) { String(cString: $0) } }
}
func allowedCaller(_ fd: Int32, pidFile: String, script: String) -> String? {
  let pid = peerPid(fd)
  guard pid > 0 else { return "认不出连接方" }
  guard let s = try? String(contentsOfFile: pidFile, encoding: .utf8), let daemonPid = pid_t(s.trimmingCharacters(in: .whitespacesAndNewlines)), daemonPid == pid else { return "连接方不是 daemon(PID 对不上)" }
  guard let exe = execPath(pid), (exe as NSString).lastPathComponent == "node" else { return "连接方不是 node" }
  let cwd = procCwd(pid) ?? "/"
  let args = procArgs(pid).map { $0.hasPrefix("/") ? $0 : ((cwd as NSString).appendingPathComponent($0) as NSString).standardizingPath }
  guard args.contains((script as NSString).standardizingPath) else { return "连接方命令行里没有 \(script)" }
  return nil
}

// ---------- AX ----------
func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
  var v: AnyObject?
  return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
}
func str(_ el: AXUIElement, _ name: String) -> String? { attr(el, name) as? String }
func children(_ el: AXUIElement) -> [AXUIElement] { (attr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }

// 硬拒: 只认 Chrome 系列
func chromeApp(_ pid: pid_t) -> String? {
  guard let app = NSRunningApplication(processIdentifier: pid) else { return "进程 \(pid) 不是图形应用(更不是 Chrome), 拒绝操作" }
  guard let id = app.bundleIdentifier, CHROME_BUNDLES.contains(id) else { return "进程 \(pid)(\(app.bundleIdentifier ?? "无 bundle id"))不是 Chrome, 拒绝操作" }
  return nil
}

// 只读诊断: Chrome 各窗口里的对话框 / 气泡有哪些按钮和文字(不读任何输入框的值; 密码框只报类型)
func describe(_ pid: pid_t) -> [[String: Any]] {
  let app = AXUIElementCreateApplication(pid)
  var out: [[String: Any]] = []
  for w in (attr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? [] {
    var buttons: [String] = [], texts: [String] = [], fields: [String] = []
    let intoWeb = kindOf(str(w, kAXTitleAttribute) ?? "") == .print
    func walk(_ e: AXUIElement, _ depth: Int) {
      if depth > (intoWeb ? 30 : 12) || buttons.count + texts.count > 80 { return }
      let role = str(e, kAXRoleAttribute) ?? ""
      let sub = str(e, kAXSubroleAttribute) ?? ""
      if role == "AXWebArea" && !intoWeb { return } // 网页内容不归这里管(那是 CDP 的事); 打印窗口的按钮在 Chrome 内置网页里, 只为它进去看
      if sub == kAXSecureTextFieldSubrole as String { fields.append("密码框"); return }
      if role == kAXTextFieldRole as String || role == kAXTextAreaRole as String { fields.append(str(e, kAXDescriptionAttribute) ?? "输入框"); return }
      if role == kAXButtonRole as String, let t = str(e, kAXTitleAttribute) ?? str(e, kAXDescriptionAttribute), !t.isEmpty { buttons.append(t) }
      // 打印预览里的文字是被打印的页面内容, 不读
      if role == kAXStaticTextRole as String, !intoWeb, let t = str(e, kAXValueAttribute), !t.isEmpty { texts.append(String(t.prefix(120))) }
      // 列表行 / 菜单项(自动填充下拉之类): 只取标题和描述, 不取值
      if ["AXMenuItem", "AXRow", "AXCell", "AXMenuButton", "AXPopUpButton"].contains(role), let t = str(e, kAXTitleAttribute) ?? str(e, kAXDescriptionAttribute), !t.isEmpty { texts.append("[\(role)] \(t.prefix(120))") }
      for c in children(e) { walk(c, depth + 1) }
    }
    walk(w, 0)
    out.append(["title": str(w, kAXTitleAttribute) ?? "", "role": str(w, kAXRoleAttribute) ?? "", "subrole": str(w, kAXSubroleAttribute) ?? "", "buttons": buttons, "texts": texts, "fields": fields])
  }
  return out
}

// ---------- 语义化动作: 认窗口按标题, 认按钮按文字(中英文对照; 中文已在 Chrome 156 上实测, 英文按 Chrome 的英文文案写, 未实测) ----------
enum Kind: String { case passwordSave = "password_save", permission = "permission", print = "print", downloads = "downloads", other = "other" }
func kindOf(_ title: String) -> Kind {
  if title.contains("保存密码") || title.localizedCaseInsensitiveContains("save password") { return .passwordSave }
  if title.contains("想获得以下权限") || title.localizedCaseInsensitiveContains(" wants to") { return .permission }
  if title == "打印" || title == "Print" { return .print }
  if title.contains("下载记录") || title.localizedCaseInsensitiveContains("downloads") { return .downloads }
  return .other
}
// 浏览器主窗口(标题以 " - Google Chrome" 结尾)不算「界面弹窗」
func uiWindows(_ pid: pid_t) -> [(AXUIElement, String, Kind)] {
  let app = AXUIElementCreateApplication(pid)
  return ((attr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? []).compactMap { w in
    // 锁屏时 AXWindows 里只剩应用本身(AXApplication, 标题 Chrome)而没有窗口(实测): 只认真正的窗口
    guard str(w, kAXRoleAttribute) == kAXWindowRole as String else { return nil }
    guard str(w, kAXSubroleAttribute) != kAXStandardWindowSubrole as String else { return nil }
    let t = str(w, kAXTitleAttribute) ?? ""
    return (w, t, kindOf(t))
  }
}
// 永远不按的按钮(就算哪天动作表写错了): 显示密码
func neverPress(_ t: String) -> Bool { t.localizedCaseInsensitiveContains("show password") || t.contains("显示密码") }
// 在一个窗口里按文字找按钮并按下; intoWeb: 打印预览的按钮在 Chrome 内置网页里, 只有打印窗口允许往里找
func pressButton(_ w: AXUIElement, labels: [String], intoWeb: Bool = false) -> String? {
  var found: AXUIElement? = nil, label = ""
  func walk(_ e: AXUIElement, _ depth: Int) {
    if found != nil || depth > 30 { return }
    let role = str(e, kAXRoleAttribute) ?? ""
    if role == "AXWebArea" && !intoWeb { return }
    if str(e, kAXSubroleAttribute) == kAXSecureTextFieldSubrole as String { return }
    // 标题可能是空字符串(网页里的按钮常这样), 这时看描述
    if role == kAXButtonRole as String, let t = [str(e, kAXTitleAttribute), str(e, kAXDescriptionAttribute)].compactMap({ $0 }).first(where: { !$0.isEmpty }), labels.contains(t), !neverPress(t) { found = e; label = t; return }
    for c in children(e) { walk(c, depth + 1) }
  }
  walk(w, 0)
  guard let b = found, AXUIElementPerformAction(b, kAXPressAction as CFString) == .success else { return nil }
  return label
}
let ACTIONS: [String: (Kind, [String], Bool)] = [
  "password_save": (.passwordSave, ["保存", "Save"], false),
  "password_never": (.passwordSave, ["一律不", "Never"], false),
  "password_dismiss": (.passwordSave, ["不用了", "No thanks", "Not now"], false),
  "permission_allow": (.permission, ["允许", "Allow", "在访问期间允许", "Allow while visiting the site"], false),
  "permission_block": (.permission, ["屏蔽", "Block", "一律不允许", "Never allow"], false),
  "print_cancel": (.print, ["取消", "Cancel"], true),
]

func handle(_ req: [String: Any]) -> [String: Any] {
  let cmd = req["cmd"] as? String ?? ""
  let args = req["args"] as? [String: Any] ?? [:]
  switch cmd {
  case "status":
    return ["ok": true, "result": ["version": VERSION, "trusted": trusted()]]
  case "describe":
    guard trusted() else { return ["ok": false, "error": ["code": "NO_PERMISSION", "message": "UI 助手没有「辅助功能」授权"]] }
    guard let pid = (args["pid"] as? NSNumber)?.int32Value else { return ["ok": false, "error": ["code": "BAD_ARGS", "message": "要给 Chrome 的 pid"]] }
    if let why = chromeApp(pid) { return ["ok": false, "error": ["code": "NOT_ALLOWED", "message": why]] }
    return ["ok": true, "result": ["windows": describe(pid)]]
  case "list", "act":
    guard trusted() else { return ["ok": false, "error": ["code": "NO_PERMISSION", "message": "UI 助手没有「辅助功能」授权"]] }
    guard let pid = (args["pid"] as? NSNumber)?.int32Value else { return ["ok": false, "error": ["code": "BAD_ARGS", "message": "要给 Chrome 的 pid"]] }
    if let why = chromeApp(pid) { return ["ok": false, "error": ["code": "NOT_ALLOWED", "message": why]] }
    let open = uiWindows(pid)
    if cmd == "list" { return ["ok": true, "result": ["open": open.map { ["kind": $0.2.rawValue, "title": String($0.1.prefix(120))] }]] }
    guard let a = args["action"] as? String, let (kind, labels, intoWeb) = ACTIONS[a] else { return ["ok": false, "error": ["code": "BAD_ARGS", "message": "未知动作; 可用: \(ACTIONS.keys.sorted().joined(separator: " / "))"]] }
    guard let w = open.first(where: { $0.2 == kind }) else { return ["ok": false, "error": ["code": "NOT_FOUND", "message": "现在没有 \(kind.rawValue) 类的浏览器界面"]] }
    guard let pressed = pressButton(w.0, labels: labels, intoWeb: intoWeb) else { return ["ok": false, "error": ["code": "NOT_FOUND", "message": "「\(w.1.prefix(80))」里没找到按钮 \(labels.joined(separator: " / "))"]] }
    return ["ok": true, "result": ["kind": kind.rawValue, "title": String(w.1.prefix(120)), "pressed": pressed]]
  default:
    return ["ok": false, "error": ["code": "BAD_ARGS", "message": "未知命令 \(cmd)"]]
  }
}

// ---------- 服务 ----------
func serve(sock: String, pidFile: String, script: String) -> Never {
  unlink(sock)
  let fd = socket(AF_UNIX, SOCK_STREAM, 0)
  var addr = sockaddr_un(); addr.sun_family = sa_family_t(AF_UNIX)
  let bytes = Array(sock.utf8)
  guard bytes.count < MemoryLayout.size(ofValue: addr.sun_path) else { fputs("socket 路径太长\n", stderr); exit(2) }
  withUnsafeMutableBytes(of: &addr.sun_path) { p in for (i, b) in bytes.enumerated() { p[i] = b }; p[bytes.count] = 0 }
  let ok = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
  guard ok == 0 else { fputs("bind 失败: \(String(cString: strerror(errno)))\n", stderr); exit(2) }
  chmod(sock, 0o600)
  listen(fd, 8)
  print("ui-helper \(VERSION) listen \(sock) trusted=\(trusted())"); fflush(stdout)
  while true {
    let c = accept(fd, nil, nil)
    if c < 0 { continue }
    DispatchQueue.global().async {
      defer { close(c) }
      let reply = { (o: [String: Any]) in
        if var d = try? JSONSerialization.data(withJSONObject: o) { d.append(10); _ = d.withUnsafeBytes { write(c, $0.baseAddress, d.count) } }
      }
      let denied = allowedCaller(c, pidFile: pidFile, script: script)
      var buf = Data(); var chunk = [UInt8](repeating: 0, count: 65536)
      while true {
        let n = read(c, &chunk, chunk.count)
        if n <= 0 { return }
        buf.append(chunk, count: n)
        while let i = buf.firstIndex(of: 10) {
          let line = buf.subdata(in: buf.startIndex..<i); buf.removeSubrange(buf.startIndex...i)
          guard let req = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else { reply(["ok": false, "error": ["code": "BAD_ARGS", "message": "不是 JSON"]]); continue }
          // 不是 daemon: 照协议回一条拒绝(读完请求再回, 对方不会因为连接先被关而写失败), 然后断开
          if let why = denied { reply(["id": req["id"] ?? NSNull(), "ok": false, "error": ["code": "NOT_ALLOWED", "message": why]]); return }
          var res = handle(req); res["id"] = req["id"] ?? NSNull()
          reply(res)
        }
      }
    }
  }
}

let a = CommandLine.arguments
func opt(_ k: String) -> String? { a.firstIndex(of: k).flatMap { $0 + 1 < a.count ? a[$0 + 1] : nil } }
if a.contains("--check") {
  print("{\"version\":\"\(VERSION)\",\"trusted\":\(trusted())}")
} else if let s = opt("--serve"), let p = opt("--daemon-pid-file"), let d = opt("--daemon-script") {
  // --pid-file: 经 open(LaunchServices)启动时调用方拿不到 PID, 写出来好精确停掉
  if let pf = opt("--pid-file") { try? String(getpid()).write(toFile: pf, atomically: true, encoding: .utf8) }
  serve(sock: s, pidFile: p, script: d)
} else {
  fputs("用法: BrowserMeshUIHelper --check | --serve <sock> --daemon-pid-file <f> --daemon-script <daemon.mjs>\n", stderr); exit(1)
}
