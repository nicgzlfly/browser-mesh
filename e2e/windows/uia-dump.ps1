# e2e 诊断(只读): 桌面上所有顶层窗口 + Chrome 窗口的 UIA 树 + 可选整屏截图。只取名字 / class / 控件类型, 不读任何值
# 用法: powershell -File e2e/windows/uia-dump.ps1 -Out <txt> [-ChromePid <pid>] [-Shot <png>]
param([string]$Out, [int]$ChromePid = 0, [string]$Shot = '')
$ErrorActionPreference = 'Continue'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class BmWin {
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
$lines = New-Object System.Collections.Generic.List[string]
$me = [System.Diagnostics.Process]::GetCurrentProcess()
$lines.Add("session=$($me.SessionId) interactive=$([Environment]::UserInteractive) foreground=$([BmWin]::GetForegroundWindow())")
$root = [System.Windows.Automation.AutomationElement]::RootElement
$tops = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($w in $tops) {
  try {
    $c = $w.Current
    $h = [IntPtr]$c.NativeWindowHandle
    $pn = '?'; try { $pn = (Get-Process -Id $c.ProcessId -ErrorAction Stop).ProcessName } catch {}
    $owner = 0; if ($h -ne [IntPtr]::Zero) { $owner = [BmWin]::GetWindow($h, 4) }
    $lines.Add("TOP pid=$($c.ProcessId) proc=$pn hwnd=$h owner=$owner class=$($c.ClassName) offscreen=$($c.IsOffscreen) name=$($c.Name)")
  } catch { $lines.Add("TOP (读不到) $_") }
}
$script:n = 0
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
function Dump($e, $d) {
  if ($script:n -ge 800 -or $d -gt 40) { return }
  $script:n++
  try {
    $c = $e.Current
    $pw = ''; if ($c.IsPassword) { $pw = ' (password)' }
    $lines.Add(('  ' * $d) + "$($c.ControlType.ProgrammaticName) [$($c.ClassName)] '$($c.Name)'$pw")
    if ($c.ControlType -eq [System.Windows.Automation.ControlType]::Document) { return } # 网页内容不展开
    $ch = $walker.GetFirstChild($e)
    while ($ch -ne $null) { Dump $ch ($d + 1); $ch = $walker.GetNextSibling($ch) }
  } catch { $lines.Add(('  ' * $d) + "(读不到) $_") }
}
if ($ChromePid -gt 0) {
  foreach ($w in $tops) {
    if ($w.Current.ProcessId -eq $ChromePid) { $lines.Add("== TREE hwnd=$($w.Current.NativeWindowHandle) name=$($w.Current.Name)"); Dump $w 0 }
  }
}
[IO.File]::WriteAllLines($Out, $lines)
if ($Shot) {
  try {
    $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
    $bmp.Save($Shot, [System.Drawing.Imaging.ImageFormat]::Png)
  } catch { Add-Content -Path $Out -Value "截屏失败: $_" }
}
