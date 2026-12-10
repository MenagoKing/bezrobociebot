import { execFile } from 'node:child_process';

// Ukryte okno przeglądarki konta bez ikony na pasku zadań (tylko Windows).
//
// Część stron (GMGN) pokazuje Cloudflare przeglądarce bez okna (headless), a zwykłemu oknu nie. Dlatego konto może
// działać „w tle” w prawdziwym oknie Chrome — ustawionym poza ekranem i oznaczonym jako okno narzędziowe
// (WS_EX_TOOLWINDOW). Takie okno nie ma przycisku na pasku zadań ani pozycji pod Alt+Tab, ale dalej jest zwykłym,
// działającym oknem (nie jest ukryte ani zminimalizowane, więc strona nie jest usypiana).
//
// Okna Chrome należą do głównego procesu przeglądarki (PID z Puppeteera). Zmiana stylu wymaga chwilowego schowania
// okna i pokazania go bez aktywacji — dopiero wtedy pasek zadań usuwa przycisk.

const SCRIPT = (pid: number) => `
$ErrorActionPreference = 'Stop'
$src = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class SoldeskHide {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr h, int i, int v);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint f);
  const int GWL_EXSTYLE = -20, WS_EX_TOOLWINDOW = 0x80, WS_EX_APPWINDOW = 0x40000;
  const int SW_HIDE = 0, SW_SHOWNOACTIVATE = 4;
  const uint SWP_NOSIZE = 0x1, SWP_NOZORDER = 0x4, SWP_NOACTIVATE = 0x10;
  public static int Hide(uint target) {
    int n = 0;
    EnumWindows((h, l) => {
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (pid != target || !IsWindowVisible(h)) return true;
      var cls = new StringBuilder(64);
      GetClassName(h, cls, 64);
      if (!cls.ToString().StartsWith("Chrome_WidgetWin")) return true;
      int ex = GetWindowLong(h, GWL_EXSTYLE);
      ShowWindow(h, SW_HIDE);
      SetWindowLong(h, GWL_EXSTYLE, (ex | WS_EX_TOOLWINDOW) & ~WS_EX_APPWINDOW);
      SetWindowPos(h, IntPtr.Zero, -32000, -32000, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
      ShowWindow(h, SW_SHOWNOACTIVATE);
      n++;
      return true;
    }, IntPtr.Zero);
    return n;
  }
}
'@
Add-Type -TypeDefinition $src
for ($i = 0; $i -lt 40; $i++) {
  $n = [SoldeskHide]::Hide(${pid})
  if ($n -gt 0) { Write-Output $n; exit 0 }
  Start-Sleep -Milliseconds 150
}
Write-Output 0
`;

/**
 * Chowa okna przeglądarki o danym PID z paska zadań i Alt+Tab, przenosząc je poza ekran. Zwraca liczbę zmienionych
 * okien (0 = nie znaleziono okna). Na innych systemach niż Windows nic nie robi i zwraca 0.
 */
export function hideBrowserFromTaskbar(pid: number | undefined): Promise<number> {
  if (process.platform !== 'win32' || !pid || !Number.isInteger(pid)) return Promise.resolve(0);
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT(pid)],
      { windowsHide: true, timeout: 20_000 },
      (err, stdout) => {
        if (err) return resolve(0);
        const n = Number.parseInt(String(stdout).trim().split(/\s+/).pop() ?? '0', 10);
        resolve(Number.isFinite(n) ? n : 0);
      },
    );
  });
}
