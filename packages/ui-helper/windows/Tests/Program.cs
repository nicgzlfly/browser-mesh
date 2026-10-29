// Windows UI 助手的纯逻辑单测(在 Linux 容器里跑): 命令行拆分、路径规范化、调用方核对、硬拒名单、协议处理(假 UIA)
using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json.Nodes;
using BrowserMesh.UiHelper;

int pass = 0, fail = 0;
void Expect(string label, bool cond, string detail = "") { if (cond) pass++; else fail++; Console.WriteLine($"  {(cond ? "✔" : "✘")} {label}{(detail != "" ? " · " + detail : "")}"); }
string J(IEnumerable<string> xs) => string.Join(" | ", xs);

Console.WriteLine("== 命令行拆分(CommandLineToArgvW 规则)");
var a = CmdLine.Split(@"""C:\Program Files\nodejs\node.exe"" ""C:\Work\u\bm\packages\daemon\daemon.mjs""");
Expect("带空格的程序名 + 引号参数", a.SequenceEqual(new[] { @"C:\Program Files\nodejs\node.exe", @"C:\Work\u\bm\packages\daemon\daemon.mjs" }), J(a));
a = CmdLine.Split(@"node.exe  C:\bm\daemon.mjs   --x ""a b""");
Expect("不带引号 + 多个空格", a.SequenceEqual(new[] { "node.exe", @"C:\bm\daemon.mjs", "--x", "a b" }), J(a));
a = CmdLine.Split(@"x.exe ""a\""b"" c\\""d e"" f\\\""g");
Expect("反斜杠 + 引号: \\\" 是字面引号, \\\\\" 是一个反斜杠 + 切换引号", a.SequenceEqual(new[] { "x.exe", "a\"b", "c\\d e", "f\\\"g" }), J(a));
a = CmdLine.Split(@"x.exe ""a""""b"" C:\dir\");
Expect("引号里两个引号 = 一个字面引号; 末尾反斜杠原样", a.SequenceEqual(new[] { "x.exe", "a\"b", @"C:\dir\" }), J(a));
Expect("空命令行", CmdLine.Split("   ").Count == 0);

Console.WriteLine("== 路径规范化");
Expect("大小写 / 斜杠 / .. 统一", Rules.NormalizeWinPath(@"C:/Work/U/bm/x/../packages\Daemon\daemon.mjs") == @"c:\work\u\bm\packages\daemon\daemon.mjs", Rules.NormalizeWinPath(@"C:/Work/U/bm/x/../packages\Daemon\daemon.mjs") ?? "null");
Expect("\\\\?\\ 前缀去掉", Rules.NormalizeWinPath(@"\\?\C:\bm\daemon.mjs") == @"c:\bm\daemon.mjs");
Expect("UNC 路径", Rules.NormalizeWinPath(@"\\srv\share\a\..\b.mjs") == @"\\srv\share\b.mjs", Rules.NormalizeWinPath(@"\\srv\share\a\..\b.mjs") ?? "null");
Expect("相对路径 → null", Rules.NormalizeWinPath(@"packages\daemon\daemon.mjs") == null && Rules.NormalizeWinPath(@"C:daemon.mjs") == null && Rules.NormalizeWinPath(@"\daemon.mjs") == null);
Expect("设备路径(\\\\.\\)不当文件路径", Rules.NormalizeWinPath(@"\\.\pipe\x") == null);
Expect(".. 不能越过盘符根", Rules.NormalizeWinPath(@"C:\..\..\Windows") == @"c:\windows");

Console.WriteLine("== 调用方核对: 只认 daemon");
const string SCRIPT = @"C:\Work\u\bm\packages\daemon\daemon.mjs";
const string NODE = @"C:\Program Files\nodejs\node.exe";
string? R(int pid, string? pidFile, string? exe, string? cmd) => Rules.CallerRefusal(pid, pidFile, exe, cmd, SCRIPT);
Expect("PID 对、node.exe、命令行带脚本绝对路径 → 放行", R(42, "42\r\n", NODE, $"\"{NODE}\" \"{SCRIPT}\"") == null);
Expect("脚本路径大小写 / 斜杠不同也认(Windows 路径不分大小写)", R(42, "42", NODE, @"node c:/work/U/BM/packages/daemon/daemon.mjs") == null);
Expect("PID 文件里不是它 → 拒绝", R(42, "43", NODE, $"node \"{SCRIPT}\"")?.Contains("PID 对不上") == true);
Expect("PID 文件读不到 → 拒绝", R(42, null, NODE, $"node \"{SCRIPT}\"")?.Contains("PID 对不上") == true);
Expect("PID 文件内容是乱的 → 拒绝", R(42, "42abc", NODE, $"node \"{SCRIPT}\"")?.Contains("PID 对不上") == true);
Expect("不是 node(python 命令行里也带脚本) → 拒绝", R(42, "42", @"C:\Python\python.exe", $"python \"{SCRIPT}\"")?.Contains("不是 node") == true);
Expect("程序名只是像 node(node.exe.bak / mynode.exe) → 拒绝", R(42, "42", @"C:\x\node.exe.bak", $"node \"{SCRIPT}\"") != null && R(42, "42", @"C:\x\mynode.exe", $"node \"{SCRIPT}\"") != null);
Expect("读不到程序路径 → 拒绝", R(42, "42", null, $"node \"{SCRIPT}\"") != null);
Expect("node 但命令行里没有 daemon 脚本 → 拒绝", R(42, "42", NODE, @"node C:\evil\agent.mjs")?.Contains("命令行里没有") == true);
Expect("脚本路径只是前缀相同(daemon.mjs.evil) → 拒绝", R(42, "42", NODE, $"node \"{SCRIPT}.evil\"") != null);
Expect("脚本藏在别的参数里(--x=路径) → 拒绝", R(42, "42", NODE, $"node C:\\evil.mjs \"--x={SCRIPT}\"") != null);
Expect("相对路径的脚本参数不认(读不到对方当前目录, 不猜)", R(42, "42", NODE, @"node packages\daemon\daemon.mjs") != null);
Expect("程序名位置写的是脚本也不算(第一个是程序本身)", R(42, "42", NODE, $"\"{SCRIPT}\"") != null);
Expect("命令行读不到 → 拒绝", R(42, "42", NODE, null) != null);
Expect("PID 不合法 → 拒绝", R(0, "0", NODE, $"node \"{SCRIPT}\"") != null);
Expect("助手自己配的脚本不是绝对路径 → 拒绝一切", Rules.CallerRefusal(42, "42", NODE, @"node daemon.mjs", "daemon.mjs") != null);

Console.WriteLine("== 只碰 Chrome");
Expect("chrome.exe → 可以", Rules.ChromeRefusal(7, @"C:\Program Files\Google\Chrome\Application\chrome.exe") == null);
Expect("Chrome for Testing(也叫 chrome.exe) → 可以", Rules.ChromeRefusal(7, @"C:\Work\cft\chrome-win64\CHROME.EXE") == null);
Expect("凭据框 / Windows Hello → 拒绝, 说明是系统安全界面", Rules.ChromeRefusal(7, @"C:\Windows\System32\CredentialUIBroker.exe")?.Contains("系统安全界面") == true);
Expect("UAC(consent.exe) → 拒绝", Rules.ChromeRefusal(7, @"C:\Windows\System32\consent.exe")?.Contains("系统安全界面") == true);
Expect("安全中心 → 拒绝", Rules.ChromeRefusal(7, @"C:\Windows\SystemApps\x\SecHealthUI.exe")?.Contains("系统安全界面") == true);
Expect("助手自己 → 拒绝", Rules.ChromeRefusal(7, @"C:\bm\BrowserMeshUIHelper.exe")?.Contains("系统安全界面") == true);
Expect("记事本 → 拒绝, 说明不是 Chrome", Rules.ChromeRefusal(7, @"C:\Windows\notepad.exe")?.Contains("不是 Chrome") == true);
Expect("系统目录里冒名的 chrome.exe → 拒绝", Rules.ChromeRefusal(7, @"C:\Windows\System32\chrome.exe")?.Contains("系统目录") == true);
Expect("进程不存在 → 拒绝", Rules.ChromeRefusal(7, null) != null);

Console.WriteLine("== 认界面");
Expect("保存密码", Rules.KindOf("要保存密码吗？") == Kind.PasswordSave && Rules.KindOf("Save password?") == Kind.PasswordSave);
Expect("网站权限", Rules.KindOf("http://a.localhost 想获得以下权限：控制您的 MIDI 设备") == Kind.Permission && Rules.KindOf("example.com wants to") == Kind.Permission);
Expect("其他", Rules.KindOf("新标签页 - Google Chrome") == Kind.Other);

Console.WriteLine("== 嵌在主窗口里的气泡(按 CI 真机 Chrome 156 的 UIA 结构)");
Expect("权限框: Chrome_WidgetWin_1 下的 RootView(Window) → 标题取 RootView 名字", Rules.EmbeddedPopupTitle("Chrome_WidgetWin_1", "http://a.localhost:47899 wants to", "RootView", "http://a.localhost:47899 wants to: Control and reprogram your MIDI devices") == "http://a.localhost:47899 wants to: Control and reprogram your MIDI devices");
Expect("保存密码: RootView 名字 Save password? → 认成 password_save", Rules.KindOf(Rules.EmbeddedPopupTitle("Chrome_WidgetWin_1", "Save password?", "RootView", "Save password?")!) == Kind.PasswordSave);
Expect("RootView 没名字 → 用部件名字", Rules.EmbeddedPopupTitle("Chrome_WidgetWin_1", "x wants to", "RootView", "") == "x wants to");
Expect("主窗口自己的根(BrowserRootView)不算", Rules.EmbeddedPopupTitle("BrowserRootView", "about:blank - Google Chrome", "NonClientView", "") == null);
Expect("网页区域的 Chrome_WidgetWin_1(底下是 View / Document, 没有 RootView)不算", Rules.EmbeddedPopupTitle("Chrome_WidgetWin_1", "", "View", "") == null && Rules.EmbeddedPopupTitle("Chrome_WidgetWin_1", "", "", "BM login fixture") == null);
Expect("D3D 层不算", Rules.EmbeddedPopupTitle("Intermediate D3D Window", "", "RootView", "x") == null);
Expect("「显示密码」永远不按(中英文)", Rules.NeverPress("Show password") && Rules.NeverPress("显示密码") && !Rules.NeverPress("No thanks"));
Expect("按按钮时不进密码框和密码下拉(显示密码按钮在里面)", Rules.SkipSubtree("EditablePasswordCombobox", false) && Rules.SkipSubtree("Textfield", true) && !Rules.SkipSubtree("EditableCombobox", false) && !Rules.SkipSubtree("DialogClientView::ButtonRowContainer", false));
Expect("真机看到的按钮文字都在动作表里", Rules.ACTIONS["permission_allow"].Labels.Contains("Allow") && Rules.ACTIONS["permission_block"].Labels.Contains("Block") && Rules.ACTIONS["permission_allow"].Labels.Contains("Allow while visiting the site") && Rules.ACTIONS["permission_block"].Labels.Contains("Never allow") && Rules.ACTIONS["password_dismiss"].Labels.Contains("No thanks") && Rules.ACTIONS["password_never"].Labels.Contains("Never") && Rules.ACTIONS["password_save"].Labels.Contains("Save"));
Expect("动作表里没有任何「显示密码」", Rules.ACTIONS.Values.SelectMany(v => v.Labels).All(l => !Rules.NeverPress(l)));

Console.WriteLine("== 协议处理(假 UIA)");
var ui = new FakeUi();
var h = new Handler(ui);
JsonObject Call(string cmd, JsonObject? args = null) => h.Handle(new JsonObject { ["cmd"] = cmd, ["args"] = args ?? new JsonObject() });
string Code(JsonObject r) => r["error"]?["code"]?.GetValue<string>() ?? "";
string Msg(JsonObject r) => r["error"]?["message"]?.GetValue<string>() ?? "";
var r = Call("status");
Expect("status: 版本 + trusted=true(Windows 没有授权隔离) + isolation=none", r["ok"]!.GetValue<bool>() && r["result"]!["trusted"]!.GetValue<bool>() && r["result"]!["isolation"]!.GetValue<string>() == "none");
Expect("未知命令 → BAD_ARGS", Code(Call("click_anything", new JsonObject { ["x"] = 1 })) == "BAD_ARGS");
Expect("没给 pid → BAD_ARGS", Code(Call("list")) == "BAD_ARGS");
Expect("pid 是字符串 → BAD_ARGS", Code(Call("list", new JsonObject { ["pid"] = "100" })) == "BAD_ARGS");
ui.Calls.Clear();
r = Call("list", new JsonObject { ["pid"] = FakeUi.HELLO });
Expect("对 Windows Hello 进程 list → NOT_ALLOWED, 而且根本没去读它的界面", Code(r) == "NOT_ALLOWED" && !ui.Calls.Any(c => c != "ImagePath"), $"{Msg(r)} · calls={J(ui.Calls)}");
ui.Calls.Clear();
r = Call("act", new JsonObject { ["pid"] = FakeUi.HELLO, ["action"] = "permission_allow" });
Expect("对 Windows Hello 进程 act → NOT_ALLOWED, 没按任何东西", Code(r) == "NOT_ALLOWED" && !ui.Calls.Contains("Press"));
r = Call("describe", new JsonObject { ["pid"] = FakeUi.NOTEPAD });
Expect("对别的程序 describe → NOT_ALLOWED", Code(r) == "NOT_ALLOWED");
r = Call("list", new JsonObject { ["pid"] = FakeUi.CHROME });
var open = r["result"]?["open"]?.AsArray().Select(x => $"{x!["kind"]}: {x["title"]}").ToList() ?? new();
Expect("list: 只有类型和标题", r["ok"]!.GetValue<bool>() && open.SequenceEqual(new[] { "password_save: 要保存密码吗？", "permission: http://a.localhost 想获得以下权限：控制您的 MIDI 设备" }), J(open));
r = Call("act", new JsonObject { ["pid"] = FakeUi.CHROME, ["action"] = "permission_block" });
Expect("act permission_block → 按了权限框里的「屏蔽」", r["ok"]!.GetValue<bool>() && r["result"]!["pressed"]!.GetValue<string>() == "屏蔽" && ui.LastPressWindow!.Title.Contains("权限"), r.ToJsonString());
Expect("按的时候只给了这个动作的按钮文字", ui.LastLabels!.SequenceEqual(Rules.ACTIONS["permission_block"].Labels));
r = Call("act", new JsonObject { ["pid"] = FakeUi.CHROME, ["action"] = "password_dismiss" });
Expect("act password_dismiss → 按了密码气泡里的「不用了」", r["ok"]!.GetValue<bool>() && r["result"]!["pressed"]!.GetValue<string>() == "不用了" && ui.LastPressWindow!.Title.Contains("密码"));
r = Call("act", new JsonObject { ["pid"] = FakeUi.CHROME, ["action"] = "password_never" });
Expect("气泡里没有那个按钮 → NOT_FOUND", Code(r) == "NOT_FOUND" && Msg(r).Contains("没找到按钮"), Msg(r));
r = Call("act", new JsonObject { ["pid"] = FakeUi.CHROME, ["action"] = "print_cancel" });
Expect("print_cancel 在 Windows 上不提供 → BAD_ARGS", Code(r) == "BAD_ARGS", Msg(r));
r = Call("act", new JsonObject { ["pid"] = FakeUi.CHROME, ["action"] = "click" });
Expect("通用点击不存在 → BAD_ARGS", Code(r) == "BAD_ARGS");
r = Call("act", new JsonObject { ["pid"] = FakeUi.CHROME_EMPTY, ["action"] = "permission_allow" });
Expect("没有对应的界面 → NOT_FOUND, 不乱按", Code(r) == "NOT_FOUND" && Msg(r).Contains("没有 permission 类"), Msg(r));

Console.WriteLine("== 一行一问一答");
ui.Calls.Clear();
var line = h.HandleLine("{\"id\":9,\"cmd\":\"list\",\"args\":{\"pid\":100}}", "连接方不是 node");
var lr = JsonNode.Parse(line)!.AsObject();
Expect("调用方没通过核对 → 回 NOT_ALLOWED(带原 id), 不碰界面", lr["id"]!.GetValue<int>() == 9 && Code(lr) == "NOT_ALLOWED" && Msg(lr) == "连接方不是 node" && ui.Calls.Count == 0, line);
lr = JsonNode.Parse(h.HandleLine("{\"id\":\"a\",\"cmd\":\"status\"}", null))!.AsObject();
Expect("通过核对 → 正常处理, id 原样带回", lr["id"]!.GetValue<string>() == "a" && lr["ok"]!.GetValue<bool>());
lr = JsonNode.Parse(h.HandleLine("not json", null))!.AsObject();
Expect("不是 JSON → BAD_ARGS", Code(lr) == "BAD_ARGS");
lr = JsonNode.Parse(h.HandleLine("[1,2]", null))!.AsObject();
Expect("JSON 但不是对象 → BAD_ARGS", Code(lr) == "BAD_ARGS");

Console.WriteLine("== 启动链监视(和 daemon 一致)");
Expect("不在登录任务里 → 不盯", Rules.LauncherDepth(null, @"C:\Windows\System32\conhost.exe") == 0 && Rules.LauncherDepth("manual", @"C:\Windows\System32\conhost.exe") == 0);
Expect("登录任务 + 祖父是 conhost → 盯两层(大小写不论)", Rules.LauncherDepth("task", @"C:\WINDOWS\system32\ConHost.exe") == 2);
Expect("登录任务 + 祖父不是 conhost / 查不到 → 只盯 cmd", Rules.LauncherDepth("task", @"C:\Windows\explorer.exe") == 1 && Rules.LauncherDepth("task", null) == 1);
Expect("名字里带 conhost.exe 的别的程序不算", Rules.LauncherDepth("task", @"C:\x\notconhost.exe") == 1);

Console.WriteLine($"\n结果: {pass} 通过, {fail} 失败");
return fail;

sealed class FakeUi : IUi
{
  public const int CHROME = 100, CHROME_EMPTY = 101, HELLO = 200, NOTEPAD = 300;
  public List<string> Calls = new();
  public UiWindow? LastPressWindow; public string[]? LastLabels;
  readonly Dictionary<string, string[]> buttons = new()
  {
    ["要保存密码吗？"] = new[] { "关闭", "保存", "不用了" },
    ["http://a.localhost 想获得以下权限：控制您的 MIDI 设备"] = new[] { "关闭", "屏蔽", "允许" },
  };
  public string? ImagePath(int pid)
  {
    Calls.Add("ImagePath");
    return pid switch
    {
      CHROME or CHROME_EMPTY => @"C:\Program Files\Google\Chrome\Application\chrome.exe",
      HELLO => @"C:\Windows\System32\CredentialUIBroker.exe",
      NOTEPAD => @"C:\Windows\notepad.exe",
      _ => null,
    };
  }
  public IReadOnlyList<UiWindow> Popups(int pid)
  {
    Calls.Add("Popups");
    return pid == CHROME ? buttons.Keys.Select(t => new UiWindow(t, t)).ToList() : new List<UiWindow>();
  }
  public JsonArray Describe(int pid) { Calls.Add("Describe"); return new JsonArray(); }
  public string? Press(int pid, UiWindow w, string[] labels)
  {
    Calls.Add("Press"); LastPressWindow = w; LastLabels = labels;
    return buttons[(string)w.Handle].FirstOrDefault(labels.Contains);
  }
}
