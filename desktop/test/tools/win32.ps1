# Desktop shell acceptance helper (called by test/shell-main.js).
# ASCII only on purpose: Windows PowerShell 5.1 reads BOM-less files as ANSI and chokes on other encodings.
#
#   -Mode backdrop        DWM backdrop type, z-order position and foreground state of a window (-Hwnd)
#   -Mode print           PrintWindow a window (-Hwnd, or -Class) to -Out: captures what the window itself paints,
#                         even when it is covered by other windows
#   -Mode occlusion       is the window (-Hwnd) covered by other windows right now
#   -Mode menu            wait up to -Timeout ms for a small window (class -Class, at most -MaxWidth px wide)
#                         owned by -OwnerPid - a popup menu - print the first one to -Out
#   -Mode taskbar-button  rectangle of the taskbar button whose name starts with -Name
#   -Mode show            ShowWindow(-Cmd) on a window (-Hwnd) without activating it: 7 = minimize, 4 = restore
#   -Mode idle            how many seconds since the last keyboard or mouse input on this computer
#   -Mode windows         every top-level window of a process (-OwnerPid): hwnd|visible or hidden|class|title|rect  (debugging)
#   -Mode atpoint         the top-level window on screen at a point (-X -Y, physical pixels)                           (debugging)
param(
  [string]$Mode = 'backdrop',
  [long]$Hwnd = 0,
  [string]$Class = '',
  [int]$OwnerPid = 0,
  [int]$Delay = 0,
  [string]$Out = '',
  [string]$Name = '',
  [int]$Timeout = 3000,
  [int]$MaxWidth = 900,
  [int]$Cmd = 0,
  [int]$X = 0,
  [int]$Y = 0
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$src = @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
public static class W32 {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hwnd, int index);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUT info);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("kernel32.dll")] public static extern uint GetTickCount();
  // Which top-level window is on the screen at a point (physical pixels): hwnd|pid|class|title|rect
  public static string At(int x, int y) {
    POINT p; p.X = x; p.Y = y;
    IntPtr top = GetAncestor(WindowFromPoint(p), 2);
    RECT r; GetWindowRect(top, out r);
    uint pid; GetWindowThreadProcessId(top, out pid);
    var cls = new StringBuilder(256); GetClassName(top, cls, 256);
    var title = new StringBuilder(256); GetWindowText(top, title, 256);
    return top.ToInt64() + "|" + pid + "|" + cls + "|" + title + "|" + r.Left + "," + r.Top + "," + r.Right + "," + r.Bottom;
  }
  // Every top-level window of a process, visible or not: hwnd|visible or hidden|class|title|rect
  public static List<string> Describe(int pid) {
    var result = new List<string>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      RECT r; GetWindowRect(h, out r);
      var cls = new StringBuilder(256); GetClassName(h, cls, 256);
      var title = new StringBuilder(256); GetWindowText(h, title, 256);
      result.Add(h.ToInt64() + "|" + (IsWindowVisible(h) ? "visible" : "hidden") + "|" + cls + "|" + title + "|" + r.Left + "," + r.Top + "," + r.Right + "," + r.Bottom + "|" + (((GetWindowLong(h, -20) & 0x8) != 0) ? "topmost" : "normal") + "|" + (GetForegroundWindow() == h ? "foreground" : "-"));
      return true;
    }, IntPtr.Zero);
    return result;
  }
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUT { public uint cbSize; public uint dwTime; }
  public static bool IsMinimized(IntPtr h) { return (GetWindowLong(h, -16) & 0x20000000) != 0; }
  // Seconds since the last keyboard or mouse input anywhere on this computer
  public static int IdleSeconds() {
    LASTINPUT info = new LASTINPUT();
    info.cbSize = (uint)Marshal.SizeOf(info);
    GetLastInputInfo(ref info);
    return (int)(unchecked(GetTickCount() - info.dwTime) / 1000);
  }

  // Visible top-level windows of a process; with cls == "" every class qualifies.
  public static List<IntPtr> Find(string cls, int pid) {
    var result = new List<IntPtr>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (pid != 0 && p != pid) return true;
      if (!IsWindowVisible(h)) return true;
      if (cls != "" && ClassName(h) != cls) return true;
      result.Add(h);
      return true;
    }, IntPtr.Zero);
    return result;
  }
  public static string ClassName(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
  public static int[] Rect(IntPtr h) { RECT r; GetWindowRect(h, out r); return new[] { r.Left, r.Top, r.Right, r.Bottom }; }
  public static int Backdrop(IntPtr h) { int v; DwmGetWindowAttribute(h, 38, out v, 4); return v; }
  public static bool IsForeground(IntPtr h) { return GetForegroundWindow() == h; }
  // How many ordinary visible windows are stacked above this one (topmost windows and the shell's own are skipped).
  public static int WindowsAbove(IntPtr h) {
    int n = 0;
    for (IntPtr w = GetWindow(h, 3); w != IntPtr.Zero; w = GetWindow(w, 3)) {
      if (!IsWindowVisible(w)) continue;
      if ((GetWindowLong(w, -20) & 0x00000008) != 0) continue;
      string cls = ClassName(w);
      if (cls == "Shell_TrayWnd" || cls == "Shell_SecondaryTrayWnd" || cls == "Progman" || cls == "WorkerW") continue;
      n++;
    }
    return n;
  }
  public static bool Covered(IntPtr h) {
    int[] r = Rect(h);
    int w = r[2] - r[0], hh = r[3] - r[1];
    foreach (double fx in new[] { 0.06, 0.3, 0.7, 0.94 }) {
      foreach (double fy in new[] { 0.05, 0.5, 0.95 }) {
        POINT p; p.X = (int)(r[0] + w * fx); p.Y = (int)(r[1] + hh * fy);
        IntPtr at = WindowFromPoint(p);
        if (GetAncestor(at, 2) != h) return true;
      }
    }
    return false;
  }
  public static bool Print(IntPtr h, string path) {
    RECT r; GetWindowRect(h, out r);
    int w = r.Right - r.Left, hh = r.Bottom - r.Top;
    if (w <= 0 || hh <= 0) return false;
    using (var bmp = new Bitmap(w, hh, PixelFormat.Format32bppArgb))
    using (var g = Graphics.FromImage(bmp)) {
      g.Clear(Color.Transparent);
      IntPtr hdc = g.GetHdc();
      bool ok = PrintWindow(h, hdc, 2);
      g.ReleaseHdc(hdc);
      bmp.Save(path, ImageFormat.Png);
      return ok;
    }
  }
}
'@
Add-Type -TypeDefinition $src -ReferencedAssemblies System.Drawing
[void][W32]::SetProcessDpiAwarenessContext([IntPtr](-4))
if ($Delay -gt 0) { Start-Sleep -Milliseconds $Delay }

function Get-Target {
  if ($Hwnd -ne 0) { return [IntPtr]::new($Hwnd) }
  $found = @([W32]::Find($Class, $OwnerPid))
  if ($found.Count -eq 0) { return [IntPtr]::Zero }
  return $found[0]
}
function Describe($h) {
  return @{
    found         = ($h -ne [IntPtr]::Zero)
    hwnd          = $h.ToInt64()
    backdrop      = [W32]::Backdrop($h)
    isForeground  = [W32]::IsForeground($h)
    windowsAbove  = [W32]::WindowsAbove($h)
    covered       = [W32]::Covered($h)
    exStyle       = [W32]::GetWindowLong($h, -20)
    rect          = [W32]::Rect($h)
  }
}

switch ($Mode) {
  'backdrop' { Describe (Get-Target) | ConvertTo-Json -Compress }
  'occlusion' {
    $h = Get-Target
    if ($h -eq [IntPtr]::Zero) { Write-Output '{"found":false}'; break }
    @{ found = $true; clear = (-not [W32]::Covered($h)) } | ConvertTo-Json -Compress
  }
  'show' {
    $h = Get-Target
    if ($h -eq [IntPtr]::Zero) { Write-Output '{"found":false}'; break }
    @{ found = $true; shown = [W32]::ShowWindowAsync($h, $Cmd) } | ConvertTo-Json -Compress
  }
  'idle' {
    # PowerShell itself starts in under a second; the idle time is read once it is up
    @{ idleSeconds = [W32]::IdleSeconds() } | ConvertTo-Json -Compress
  }
  'windows' {
    # every top-level window of a process (-OwnerPid), for debugging what is really on screen
    @{ pid = $OwnerPid; windows = @([W32]::Describe($OwnerPid)) } | ConvertTo-Json -Compress -Depth 3
  }
  'atpoint' {
    # the top-level window that is on the screen at a point (-X -Y, physical pixels)
    @{ at = [W32]::At($X, $Y) } | ConvertTo-Json -Compress
  }
  'print' {
    $h = Get-Target
    if ($h -eq [IntPtr]::Zero) { Write-Output '{"found":false}'; break }
    $info = Describe $h
    $info.printed = [W32]::Print($h, $Out)
    $info | ConvertTo-Json -Compress
  }
  'menu' {
    # Electron's popup menus are small Views windows (class Chrome_WidgetWin_1) owned by this process.
    $menuClass = $(if ($Class -ne '') { $Class } else { 'Chrome_WidgetWin_1' })
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $hit = [IntPtr]::Zero
    $took = -1
    while ($sw.ElapsedMilliseconds -lt $Timeout -and $hit -eq [IntPtr]::Zero) {
      foreach ($w in @([W32]::Find($menuClass, $OwnerPid))) {
        $r = [W32]::Rect($w)
        if (($r[2] - $r[0]) -le $MaxWidth -and ($r[3] - $r[1]) -le $MaxWidth) { $hit = $w; $took = $sw.ElapsedMilliseconds; break }
      }
      if ($hit -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 40 }
    }
    $info = @{ found = ($hit -ne [IntPtr]::Zero); afterMs = $took; timeoutMs = $Timeout }
    if ($hit -ne [IntPtr]::Zero) {
      $info.rect = [W32]::Rect($hit)
      if ($Out -ne '') { $info.printed = [W32]::Print($hit, $Out) }
    }
    $info | ConvertTo-Json -Compress
  }
  'taskbar-button' {
    # Taskbar buttons carry the window title as their name; with an overlay badge the badge text is appended,
    # so match on "name starts with".
    $AE = [System.Windows.Automation.AutomationElement]
    $tray = @([W32]::Find('Shell_TrayWnd', 0)) | Select-Object -First 1
    $info = @{ found = $false; names = @() }
    if ($tray) {
      $cond = New-Object System.Windows.Automation.PropertyCondition($AE::ClassNameProperty, 'Taskbar.TaskListButtonAutomationPeer')
      $buttons = $AE::FromHandle($tray).FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
      foreach ($b in $buttons) {
        $n = $b.Current.Name
        $info.names += $n
        if (-not $info.found -and $Name -ne '' -and $n.StartsWith($Name)) {
          $r = $b.Current.BoundingRectangle
          $info.found = $true
          $info.name = $n
          $info.rect = @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height)
        }
      }
    }
    $info | ConvertTo-Json -Compress -Depth 3
  }
}
