// Browser Mesh UI 助手(Windows): 经 UI Automation 操作 Chrome 自身的界面(保存密码气泡、网站权限请求……)
// 和 macOS 版不同: Windows 没有 TCC 那样的授权隔离, 同一用户的任何程序本来就能用 UIA 点别的窗口。
// 所以这个助手不「增加」能力, 它的意义是给 agent 一个只有语义化动作的口子; 真正的安全底线是 Windows Hello 确认门(别的程序点不到)。
//
// 约束(写死, 不可配置):
//   1. 只收 daemon 发来的指令: 命名管道(只限本用户) + 每个连接按 GetNamedPipeClientProcessId 核对 PID = daemon 的 PID、程序是 node.exe、命令行带 daemon.mjs 的绝对路径
//   2. 只操作 chrome.exe / chromium.exe; 凭据框(Windows Hello)、UAC、安全中心等系统界面一律拒绝
//   3. 只有语义化命令, 没有「点任意坐标 / 任意元素」; 不读任何输入框的值, 密码框只报类型
//
// 用法: BrowserMeshUIHelper.exe --check
//       BrowserMeshUIHelper.exe --serve \\.\pipe\<name> --daemon-pid-file <f> --daemon-script <daemon.mjs 绝对路径> [--pid-file <f>]
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Automation;
using BrowserMesh.UiHelper;

static class Native
{
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder buf, ref uint size);
  [DllImport("ntdll.dll")] public static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr buf, int len, out int retLen);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const int ProcessCommandLineInformation = 60; // Windows 8.1+, 只要 PROCESS_QUERY_LIMITED_INFORMATION

  public static string? ImagePath(int pid)
  {
    var h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)pid);
    if (h == IntPtr.Zero) return null;
    try { var sb = new StringBuilder(1024); uint n = (uint)sb.Capacity; return QueryFullProcessImageName(h, 0, sb, ref n) ? sb.ToString() : null; }
    finally { CloseHandle(h); }
  }

  // PROCESS_BASIC_INFORMATION: 6 个指针宽的字段, 最后一个是父进程 PID
  public static int? ParentPid(int pid)
  {
    var h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)pid);
    if (h == IntPtr.Zero) return null;
    var buf = Marshal.AllocHGlobal(6 * IntPtr.Size);
    try { return NtQueryInformationProcess(h, 0, buf, 6 * IntPtr.Size, out _) == 0 ? (int)Marshal.ReadIntPtr(buf, 5 * IntPtr.Size) : null; }
    finally { Marshal.FreeHGlobal(buf); CloseHandle(h); }
  }

  public static string? CommandLine(int pid)
  {
    var h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)pid);
    if (h == IntPtr.Zero) return null;
    var buf = Marshal.AllocHGlobal(65536);
    try
    {
      if (NtQueryInformationProcess(h, ProcessCommandLineInformation, buf, 65536, out _) != 0) return null;
      // 返回的是 UNICODE_STRING { ushort Length; ushort MaxLength; (对齐) PWSTR Buffer }, Buffer 指向同一块内存里的后面
      var len = Marshal.ReadInt16(buf);
      var p = Marshal.ReadIntPtr(buf, IntPtr.Size);
      return Marshal.PtrToStringUni(p, len / 2);
    }
    finally { Marshal.FreeHGlobal(buf); CloseHandle(h); }
  }
}

// UI Automation: 只看 pid 这个进程的顶层窗口; 网页内容(Document)不进去, 那是 CDP 的事
sealed class Uia : IUi
{
  const uint GW_OWNER = 4;
  public string? ImagePath(int pid) => Native.ImagePath(pid);

  static IEnumerable<AutomationElement> TopWindows(int pid) =>
    AutomationElement.RootElement.FindAll(TreeScope.Children, new PropertyCondition(AutomationElement.ProcessIdProperty, pid)).Cast<AutomationElement>();

  // 弹出界面两种来源: ① 主窗口 UIA 树里嵌着的气泡(Chrome 156 实测就是这样, 见 Rules.EmbeddedPopupTitle);
  // ② 被主窗口拥有的顶层窗口(没在真机上见过, 留着兜底)。主窗口本身(没有 owner)不算
  public IReadOnlyList<UiWindow> Popups(int pid)
  {
    var list = new List<UiWindow>();
    var walker = TreeWalker.ControlViewWalker;
    foreach (var w in TopWindows(pid))
    {
      try
      {
        var h = new IntPtr(w.Current.NativeWindowHandle);
        if (h != IntPtr.Zero && Native.GetWindow(h, GW_OWNER) != IntPtr.Zero) { if (!w.Current.IsOffscreen) list.Add(new UiWindow(w.Current.Name ?? "", w)); continue; }
        // 真机上气泡部件在第 2 层(主窗口 → BrowserRootView → 部件 → RootView); 往下找到第 4 层为止, 不进网页内容
        var level = new List<AutomationElement> { w };
        for (var depth = 0; depth < 4 && level.Count > 0; depth++)
        {
          var next = new List<AutomationElement>();
          foreach (var e in level)
            for (var c = walker.GetFirstChild(e); c != null; c = walker.GetNextSibling(c))
            {
              if (c.Current.ControlType == ControlType.Document) continue;
              next.Add(c);
              if (c.Current.ClassName != "Chrome_WidgetWin_1") continue;
              for (var r = walker.GetFirstChild(c); r != null; r = walker.GetNextSibling(r))
              {
                var t = Rules.EmbeddedPopupTitle(c.Current.ClassName, c.Current.Name, r.Current.ClassName, r.Current.Name);
                if (t != null && r.Current.ProcessId == pid) list.Add(new UiWindow(t, r));
              }
            }
          level = next;
        }
      }
      catch (ElementNotAvailableException) { }
    }
    return list;
  }

  static void Walk(AutomationElement e, int depth, int maxDepth, Func<AutomationElement, bool> visit)
  {
    if (depth > maxDepth) return;
    var ct = e.Current.ControlType;
    if (ct == ControlType.Document) return;
    if (!visit(e)) return;
    var walker = TreeWalker.ControlViewWalker;
    for (var c = walker.GetFirstChild(e); c != null; c = walker.GetNextSibling(c)) Walk(c, depth + 1, maxDepth, visit);
  }

  public JsonArray Describe(int pid)
  {
    var outArr = new JsonArray();
    foreach (var w in TopWindows(pid))
    {
      var buttons = new JsonArray(); var texts = new JsonArray(); var fields = new JsonArray();
      Walk(w, 0, 12, e =>
      {
        if (buttons.Count + texts.Count > 80) return false;
        var c = e.Current;
        if (c.ControlType == ControlType.Edit) { fields.Add(c.IsPassword ? "密码框" : (string.IsNullOrEmpty(c.Name) ? "输入框" : c.Name)); return false; } // 名字是标签, 不是值
        if (c.IsPassword) { fields.Add("密码框"); return false; }
        if (c.ControlType == ControlType.Button && !string.IsNullOrEmpty(c.Name)) buttons.Add(c.Name);
        else if (c.ControlType == ControlType.Text && !string.IsNullOrEmpty(c.Name)) texts.Add(c.Name.Length > 120 ? c.Name[..120] : c.Name);
        else if ((c.ControlType == ControlType.MenuItem || c.ControlType == ControlType.ListItem || c.ControlType == ControlType.DataItem) && !string.IsNullOrEmpty(c.Name)) texts.Add($"[{c.ControlType.ProgrammaticName}] {(c.Name.Length > 120 ? c.Name[..120] : c.Name)}");
        return true;
      });
      var h = new IntPtr(w.Current.NativeWindowHandle);
      outArr.Add(new JsonObject { ["title"] = w.Current.Name ?? "", ["class"] = w.Current.ClassName ?? "", ["owned"] = h != IntPtr.Zero && Native.GetWindow(h, GW_OWNER) != IntPtr.Zero, ["buttons"] = buttons, ["texts"] = texts, ["fields"] = fields });
    }
    return outArr;
  }

  public string? Press(int pid, UiWindow w, string[] labels)
  {
    AutomationElement? found = null;
    Walk((AutomationElement)w.Handle, 0, 30, e =>
    {
      if (found != null) return false;
      var c = e.Current;
      if (Rules.SkipSubtree(c.ClassName, c.IsPassword)) return false;
      // 再核一次进程: 只按属于这个 Chrome 进程的元素; 「显示密码」之类永远不按
      if (c.ControlType == ControlType.Button && c.ProcessId == pid && labels.Contains(c.Name) && !Rules.NeverPress(c.Name)) { found = e; return false; }
      return true;
    });
    if (found == null || !found.TryGetCurrentPattern(InvokePattern.Pattern, out var p)) return null;
    var name = found.Current.Name; // 按之前取: 按下后气泡就销毁了
    var inv = (InvokePattern)p;
    // Chrome 处理按钮时同步销毁气泡, Invoke 要很久才返回(CI 真机实测 >15s, 按钮其实早就生效了)。
    // 放后台线程, 最多等 2 秒: 立刻报错 = 没按成; 还没返回 = 已发出, 是否生效由调用方核对界面消失(daemon 的 browser_ui 会核对)
    var t = Task.Run(() => { try { inv.Invoke(); return true; } catch (Exception) { return false; } });
    if (t.Wait(2000) && !t.Result) return null;
    return name;
  }
}

static class Program
{
  static string? Opt(string[] a, string k) { var i = Array.IndexOf(a, k); return i >= 0 && i + 1 < a.Length ? a[i + 1] : null; }

  static int Main(string[] a)
  {
    if (a.Contains("--check")) { Console.WriteLine(new JsonObject { ["version"] = Rules.VERSION, ["trusted"] = true, ["isolation"] = "none" }.ToJsonString()); return 0; }
    var sock = Opt(a, "--serve"); var pidFile = Opt(a, "--daemon-pid-file"); var script = Opt(a, "--daemon-script");
    if (sock == null || pidFile == null || script == null) { Console.Error.WriteLine(@"用法: BrowserMeshUIHelper.exe --check | --serve \\.\pipe\<name> --daemon-pid-file <f> --daemon-script <daemon.mjs 绝对路径>"); return 1; }
    if (Rules.NormalizeWinPath(script) == null) { Console.Error.WriteLine("--daemon-script 要给绝对路径"); return 1; }
    if (Opt(a, "--pid-file") is string pf) File.WriteAllText(pf, Environment.ProcessId.ToString());
    WatchLauncher();
    const string PREFIX = @"\\.\pipe\";
    var name = sock.StartsWith(PREFIX, StringComparison.OrdinalIgnoreCase) ? sock[PREFIX.Length..] : sock;
    var handler = new Handler(new Uia());
    var gate = new object(); // UIA 调用一个一个来
    var first = true;
    while (true)
    {
      // CurrentUserOnly: 只有本用户能连; FirstPipeInstance: 第一个实例要求管道名还没被别人占(防抢先建同名管道冒充)
      var opts = PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly | (first ? PipeOptions.FirstPipeInstance : 0);
      NamedPipeServerStream server;
      try { server = new NamedPipeServerStream(name, PipeDirection.InOut, NamedPipeServerStream.MaxAllowedServerInstances, PipeTransmissionMode.Byte, opts); }
      catch (Exception e) when (first) { Console.Error.WriteLine($"管道 {sock} 建不起来(可能已被别的程序占用): {e.Message}"); return 2; }
      // 第一个管道实例建好才算在听(先打印再建, 调用方会连到一个还不存在的管道: CI 上实测 ENOENT)
      if (first) Console.WriteLine($"ui-helper {Rules.VERSION} listen {sock}");
      first = false;
      server.WaitForConnection();
      Task.Run(() => Serve(server, handler, gate, pidFile, script));
    }
  }

  // 登录任务被 /End 后启动链(cmd 包装 / conhost)没了就退出(见 Rules.LauncherDepth)。拿着 Process 对象(句柄)查 HasExited, PID 被复用也不会认错
  static void WatchLauncher()
  {
    var parent = Native.ParentPid(Environment.ProcessId);
    var grand = parent is int p ? Native.ParentPid(p) : null;
    var depth = Rules.LauncherDepth(Environment.GetEnvironmentVariable("BM_LAUNCHER"), grand is int g ? Native.ImagePath(g) : null);
    if (depth == 0) return;
    var watch = new List<Process>();
    foreach (var pid in new[] { parent, grand }.Take(depth))
    {
      try { watch.Add(Process.GetProcessById(pid ?? -1)); }
      catch { Console.WriteLine($"启动链进程 {pid} 已经不在, 助手退出"); Environment.Exit(0); }
    }
    new Thread(() =>
    {
      while (true)
      {
        Thread.Sleep(5000);
        var gone = watch.FirstOrDefault((w) => { try { return w.HasExited; } catch { return false; } });
        if (gone != null) { Console.WriteLine($"启动链进程 {gone.Id} 已退出(登录任务被结束), 助手跟着退出"); Environment.Exit(0); }
      }
    }) { IsBackground = true }.Start();
  }

  static void Serve(NamedPipeServerStream s, Handler handler, object gate, string pidFile, string script)
  {
    using (s)
    {
      string? refusal;
      if (!Native.GetNamedPipeClientProcessId(s.SafePipeHandle.DangerousGetHandle(), out var cpid)) refusal = "认不出连接方";
      else
      {
        string? pidText = null; try { pidText = File.ReadAllText(pidFile); } catch { }
        refusal = Rules.CallerRefusal((int)cpid, pidText, Native.ImagePath((int)cpid), Native.CommandLine((int)cpid), script);
      }
      var reader = new StreamReader(s, new UTF8Encoding(false));
      var writer = new StreamWriter(s, new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" };
      try
      {
        string? line;
        while ((line = reader.ReadLine()) != null)
        {
          string reply;
          lock (gate) reply = handler.HandleLine(line, refusal);
          writer.WriteLine(reply);
          if (refusal != null) return; // 不是 daemon: 回一条拒绝就断开
        }
      }
      catch (IOException) { }
    }
  }
}
