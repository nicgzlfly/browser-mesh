// 和 macOS 助手同一套规则: 只认 daemon、只碰 Chrome、只有语义化动作。这里是纯逻辑(不碰 Windows API), 在任何平台都能单测
using System;
using System.Collections.Generic;
using System.Linq;

namespace BrowserMesh.UiHelper;

public enum Kind { PasswordSave, Permission, Print, Downloads, Other }

public static class Rules
{
  public const string VERSION = "0.1.0";

  public static string KindName(Kind k) => k switch
  {
    Kind.PasswordSave => "password_save", Kind.Permission => "permission", Kind.Print => "print", Kind.Downloads => "downloads", _ => "other",
  };

  // 认界面按标题(中文在 macOS 的 Chrome 156 上实测过; Windows 上 Chrome 给 UIA 的名字还没在真机上看过)
  public static Kind KindOf(string title)
  {
    var t = title ?? "";
    if (t.Contains("保存密码") || t.Contains("save password", StringComparison.OrdinalIgnoreCase)) return Kind.PasswordSave;
    if (t.Contains("想获得以下权限") || t.Contains(" wants to", StringComparison.OrdinalIgnoreCase)) return Kind.Permission;
    if (t == "打印" || t == "Print") return Kind.Print;
    if (t.Contains("下载记录") || t.Contains("downloads", StringComparison.OrdinalIgnoreCase)) return Kind.Downloads;
    return Kind.Other;
  }

  // 动作 → (界面类型, 认哪些按钮文字)。打印框的按钮在 Chrome 内置网页里, 结构没观察过, Windows 上不提供
  public static readonly Dictionary<string, (Kind Kind, string[] Labels)> ACTIONS = new()
  {
    ["password_save"] = (Kind.PasswordSave, new[] { "保存", "Save" }),
    ["password_never"] = (Kind.PasswordSave, new[] { "一律不", "Never" }),
    ["password_dismiss"] = (Kind.PasswordSave, new[] { "不用了", "No thanks", "Not now" }),
    ["permission_allow"] = (Kind.Permission, new[] { "允许", "Allow", "在访问期间允许", "Allow while visiting the site" }),
    ["permission_block"] = (Kind.Permission, new[] { "屏蔽", "Block", "一律不允许", "Never allow" }),
  };

  // Windows 上 Chrome 的气泡不是单独的顶层窗口(CI 真机 Chrome 156 实测): 它在主窗口 UIA 树里(主窗口 → BrowserRootView →)
  // Pane[Chrome_WidgetWin_1](子窗口部件), 底下一个 class 为 RootView 的元素(权限框是 Window, 保存密码是 Text), 名字是标题。
  // 主窗口自己的根是 BrowserRootView, 网页区域的 Chrome_WidgetWin_1 底下没有 RootView, 都不算
  public static string? EmbeddedPopupTitle(string? widgetClass, string? widgetName, string? rootClass, string? rootName)
  {
    if (widgetClass != "Chrome_WidgetWin_1" || rootClass != "RootView") return null;
    return !string.IsNullOrEmpty(rootName) ? rootName : widgetName ?? "";
  }

  // 永远不按的按钮(就算哪天动作表写错了): 显示密码
  public static bool NeverPress(string? name) =>
    (name ?? "").Contains("show password", StringComparison.OrdinalIgnoreCase) || (name ?? "").Contains("显示密码");

  // 按按钮时不进去的子树: 密码输入框及其下拉(「显示密码」按钮就在里面)
  public static bool SkipSubtree(string? className, bool isPassword) => isPassword || (className ?? "").Contains("PasswordCombobox", StringComparison.OrdinalIgnoreCase);

  // 只碰 Chrome 系列(Chrome 稳定 / Beta / Dev / Canary / for Testing 的主程序都叫 chrome.exe)
  static readonly HashSet<string> CHROME_EXES = new(StringComparer.OrdinalIgnoreCase) { "chrome.exe", "chromium.exe" };
  // 明确点名的系统安全界面: 白名单已经挡住了, 这里再写一遍是为了报错时说清楚, 也防止有人把它们改名成 chrome.exe 之外的检查漏掉
  static readonly HashSet<string> SECURITY_EXES = new(StringComparer.OrdinalIgnoreCase)
  {
    "CredentialUIBroker.exe", // Windows Hello / 凭据框(Browser Mesh 的确认门就是它)
    "consent.exe",            // UAC
    "LogonUI.exe", "LockApp.exe",
    "SecHealthUI.exe", "SecurityHealthHost.exe", "SecurityHealthSystray.exe", // Windows 安全中心
    "SystemSettings.exe", "mmc.exe", "taskmgr.exe",
    "BrowserMeshUIHelper.exe",
  };

  public static string FileName(string path)
  {
    var p = (path ?? "").Replace('/', '\\');
    var i = p.LastIndexOf('\\');
    return i >= 0 ? p[(i + 1)..] : p;
  }

  // 返回拒绝原因, null = 是 Chrome
  public static string? ChromeRefusal(int pid, string? imagePath)
  {
    if (imagePath == null) return $"进程 {pid} 不存在或读不到它的程序路径, 拒绝操作";
    var name = FileName(imagePath);
    if (SECURITY_EXES.Contains(name)) return $"进程 {pid}({name})是系统安全界面, 永远不碰";
    if (!CHROME_EXES.Contains(name)) return $"进程 {pid}({name})不是 Chrome, 拒绝操作";
    var dir = NormalizeWinPath(imagePath) ?? "";
    var win = (Environment.GetEnvironmentVariable("SystemRoot") ?? @"C:\Windows").ToLowerInvariant().TrimEnd('\\') + "\\";
    if (dir.StartsWith(win)) return $"进程 {pid}({imagePath})在系统目录里, 不是 Chrome, 拒绝操作";
    return null;
  }

  // ---------- 调用方核对: 只认 daemon ----------
  // peerPid 来自 GetNamedPipeClientProcessId(内核给的, 对方伪造不了); 命令行要带 daemon 脚本的绝对路径
  // Windows 上读别的进程的当前目录要读它的内存, 不做: daemon 由登录任务用绝对路径启动, 相对路径一律不认
  public static string? CallerRefusal(int peerPid, string? pidFileText, string? imagePath, string? commandLine, string daemonScript)
  {
    if (peerPid <= 0) return "认不出连接方";
    if (!int.TryParse((pidFileText ?? "").Trim(), out var daemonPid) || daemonPid != peerPid) return "连接方不是 daemon(PID 对不上)";
    if (imagePath == null || !string.Equals(FileName(imagePath), "node.exe", StringComparison.OrdinalIgnoreCase)) return "连接方不是 node";
    var want = NormalizeWinPath(daemonScript);
    if (want == null) return "daemon 脚本路径不是绝对路径(助手配置错了)";
    var args = CmdLine.Split(commandLine ?? "").Skip(1).Select(NormalizeWinPath);
    if (!args.Contains(want)) return $"连接方命令行里没有 {daemonScript}";
    return null;
  }

  // 登录任务里(conhost → cmd 包装 → 助手): /End 只结束 conhost, 助手成了孤儿也不会自己退。和 daemon 一致:
  // BM_LAUNCHER=task 时盯父进程(cmd), 祖父进程是 conhost 就一起盯; 返回要盯几层, 0 = 不盯(手工 / 测试起的)
  public static int LauncherDepth(string? launcher, string? grandImage) =>
    launcher != "task" ? 0 : string.Equals(BaseName(grandImage), "conhost.exe", StringComparison.OrdinalIgnoreCase) ? 2 : 1;

  static string BaseName(string? p) => p == null ? "" : p[(p.LastIndexOfAny(new[] { '\\', '/' }) + 1)..];

  // 绝对路径规范化成小写反斜杠、去掉 . 和 ..; 不是绝对路径返回 null(Windows 路径不分大小写)
  public static string? NormalizeWinPath(string? p)
  {
    if (string.IsNullOrEmpty(p)) return null;
    var s = p.Replace('/', '\\');
    string root;
    if (s.Length >= 3 && char.IsLetter(s[0]) && s[1] == ':' && s[2] == '\\') { root = s[..2]; s = s[3..]; }
    else if (s.StartsWith(@"\\?\") && s.Length >= 7 && char.IsLetter(s[4]) && s[5] == ':' && s[6] == '\\') { root = s.Substring(4, 2); s = s[7..]; }
    else if (s.StartsWith(@"\\") && !s.StartsWith(@"\\?\") && !s.StartsWith(@"\\.\")) { var parts0 = s[2..].Split('\\'); if (parts0.Length < 2 || parts0[0] == "" || parts0[1] == "") return null; root = @"\\" + parts0[0] + "\\" + parts0[1]; s = string.Join('\\', parts0.Skip(2)); }
    else return null;
    var stack = new List<string>();
    foreach (var seg in s.Split('\\'))
    {
      if (seg == "" || seg == ".") continue;
      if (seg == "..") { if (stack.Count > 0) stack.RemoveAt(stack.Count - 1); continue; }
      stack.Add(seg);
    }
    return (root + "\\" + string.Join('\\', stack)).ToLowerInvariant();
  }
}

// 按 CommandLineToArgvW 的规则拆命令行(node 也是按这个规则拆自己的 argv)
public static class CmdLine
{
  public static List<string> Split(string cmd)
  {
    var args = new List<string>();
    int i = 0, n = cmd.Length;
    // 第一个(程序名): 引号里的原样取到下一个引号, 不处理反斜杠
    while (i < n && (cmd[i] == ' ' || cmd[i] == '\t')) i++;
    if (i >= n) return args;
    var first = new System.Text.StringBuilder();
    if (cmd[i] == '"') { i++; while (i < n && cmd[i] != '"') first.Append(cmd[i++]); if (i < n) i++; }
    else while (i < n && cmd[i] != ' ' && cmd[i] != '\t') first.Append(cmd[i++]);
    args.Add(first.ToString());
    while (true)
    {
      while (i < n && (cmd[i] == ' ' || cmd[i] == '\t')) i++;
      if (i >= n) break;
      var cur = new System.Text.StringBuilder(); var quoted = false;
      while (i < n)
      {
        var c = cmd[i];
        if (c == '\\')
        {
          int bs = 0; while (i < n && cmd[i] == '\\') { bs++; i++; }
          if (i < n && cmd[i] == '"') { cur.Append('\\', bs / 2); if (bs % 2 == 1) { cur.Append('"'); i++; } }
          else cur.Append('\\', bs);
          continue;
        }
        if (c == '"')
        {
          if (quoted && i + 1 < n && cmd[i + 1] == '"') { cur.Append('"'); i += 2; continue; } // 引号里连着两个引号 = 一个字面引号
          quoted = !quoted; i++; continue;
        }
        if (!quoted && (c == ' ' || c == '\t')) break;
        cur.Append(c); i++;
      }
      args.Add(cur.ToString());
    }
    return args;
  }
}
