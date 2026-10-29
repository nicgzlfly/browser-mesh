// 指令处理: 和 macOS 助手同一套协议(status / describe / list / act, 换行分隔 JSON)。系统界面的读写经 IUi, 测试时换成假的
using System.Collections.Generic;
using System.Linq;
using System.Text.Json.Nodes;

namespace BrowserMesh.UiHelper;

public sealed record UiWindow(string Title, object Handle);

public interface IUi
{
  string? ImagePath(int pid);                         // 进程的程序路径, 没有这个进程返回 null
  IReadOnlyList<UiWindow> Popups(int pid);            // 这个进程的弹出界面(气泡 / 对话框), 不含浏览器主窗口
  JsonArray Describe(int pid);                        // 只读诊断: 按钮文字 / 静态文字 / 输入框类型, 不含任何输入框的值
  string? Press(int pid, UiWindow w, string[] labels); // 在窗口里按文字找按钮并按下, 返回按下的文字; 只按属于 pid 的元素
}

public sealed class Handler
{
  readonly IUi ui;
  public Handler(IUi ui) { this.ui = ui; }

  static JsonObject Fail(string code, string message) => new() { ["ok"] = false, ["error"] = new JsonObject { ["code"] = code, ["message"] = message } };
  static JsonObject Ok(JsonNode result) => new() { ["ok"] = true, ["result"] = result };

  public JsonObject Handle(JsonObject req)
  {
    var cmd = req["cmd"]?.GetValueKind() == System.Text.Json.JsonValueKind.String ? req["cmd"]!.GetValue<string>() : "";
    var args = req["args"] as JsonObject ?? new JsonObject();
    // Windows 没有 macOS 那样的辅助功能授权: 同一用户的任何程序都能用 UI Automation, trusted 恒为 true
    if (cmd == "status") return Ok(new JsonObject { ["version"] = Rules.VERSION, ["trusted"] = true, ["isolation"] = "none" });
    if (cmd != "describe" && cmd != "list" && cmd != "act") return Fail("BAD_ARGS", $"未知命令 {cmd}");
    if (args["pid"] is not JsonValue pv || !pv.TryGetValue<int>(out var pid) || pid <= 0) return Fail("BAD_ARGS", "要给 Chrome 的 pid");
    var why = Rules.ChromeRefusal(pid, ui.ImagePath(pid));
    if (why != null) return Fail("NOT_ALLOWED", why);
    if (cmd == "describe") return Ok(new JsonObject { ["windows"] = ui.Describe(pid) });
    var open = ui.Popups(pid).Select(w => (w, kind: Rules.KindOf(w.Title))).ToList();
    if (cmd == "list") return Ok(new JsonObject { ["open"] = new JsonArray(open.Select(x => (JsonNode)new JsonObject { ["kind"] = Rules.KindName(x.kind), ["title"] = Cut(x.w.Title, 120) }).ToArray()) });
    var a = args["action"]?.GetValueKind() == System.Text.Json.JsonValueKind.String ? args["action"]!.GetValue<string>() : null;
    if (a == null || !Rules.ACTIONS.TryGetValue(a, out var act)) return Fail("BAD_ARGS", $"未知动作; 可用: {string.Join(" / ", Rules.ACTIONS.Keys.OrderBy(k => k, System.StringComparer.Ordinal))}");
    var hit = open.FirstOrDefault(x => x.kind == act.Kind);
    if (hit.w == null) return Fail("NOT_FOUND", $"现在没有 {Rules.KindName(act.Kind)} 类的浏览器界面");
    var pressed = ui.Press(pid, hit.w, act.Labels);
    if (pressed == null) return Fail("NOT_FOUND", $"「{Cut(hit.w.Title, 80)}」里没找到按钮 {string.Join(" / ", act.Labels)}");
    return Ok(new JsonObject { ["kind"] = Rules.KindName(act.Kind), ["title"] = Cut(hit.w.Title, 120), ["pressed"] = pressed });
  }

  static string Cut(string s, int n) => s.Length > n ? s[..n] : s;

  // 一行请求 → 一行回复; 调用方没通过核对时照协议回拒绝(读完请求再回, 对方不会因为连接先被关而写失败)
  public string HandleLine(string line, string? callerRefusal)
  {
    JsonObject? req = null;
    try { req = JsonNode.Parse(line) as JsonObject; } catch { }
    if (req == null) return Fail("BAD_ARGS", "不是 JSON").ToJsonString();
    var res = callerRefusal != null ? Fail("NOT_ALLOWED", callerRefusal) : Handle(req);
    res["id"] = req["id"]?.DeepClone();
    return res.ToJsonString();
  }
}
