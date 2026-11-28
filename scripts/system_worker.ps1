# Capri's view of the PC on Windows: which programs run, the titles of the browser/Spotify windows,
# the window in front and where a game lives. One PowerShell that stays open and answers a JSON line
# per request, instead of a tasklist, cmd or PowerShell started for each check every few seconds
# (those cost about 10 s of CPU per minute while she sat idle).
#
# Request:  {"id":1,"procs":true,"windowsOf":["chrome","spotify"],"fg":true,"paths":["VALORANT-Win64-Shipping"]}
# Answer:   {"id":1,"names":["chrome.exe",...],"windows":[{"proc":"chrome.exe","title":"..."}],"fg":{...},"found":[{"name":"...","pid":1,"path":"..."}]}

$ErrorActionPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public class CapriSystemWorker {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
}
"@

function Send($obj) {
    [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 4))
    [Console]::Out.Flush()
}

function Get-Foreground {
    $hwnd = [CapriSystemWorker]::GetForegroundWindow()
    $id = [uint32]0
    [void][CapriSystemWorker]::GetWindowThreadProcessId($hwnd, [ref]$id)
    $text = New-Object System.Text.StringBuilder 512
    [void][CapriSystemWorker]::GetWindowText($hwnd, $text, 512)
    $proc = $null
    try { $proc = [System.Diagnostics.Process]::GetProcessById([int]$id) } catch {}
    if (-not $proc) { return @{ Title = $text.ToString(); Process = ''; Path = ''; Pid = [int]$id; WindowId = $hwnd.ToInt64().ToString() } }
    $exe = ''
    try { $exe = $proc.MainModule.FileName } catch {}
    if (-not $exe) { $exe = (Get-CimInstance Win32_Process -Filter "ProcessId=$id").ExecutablePath }
    $name = $proc.ProcessName
    $proc.Dispose()
    return @{ Title = $text.ToString(); Process = $name; Path = "$exe"; Pid = [int]$id; WindowId = $hwnd.ToInt64().ToString() }
}

Send @{ ready = $true }
$served = 0

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if (-not $line) { continue }
    $id = $null
    try {
        $req = $line | ConvertFrom-Json
        $id = $req.id
        $out = @{ id = $id }
        # The plain .NET call, disposed right after: the Get-Process cmdlet builds heavy objects and
        # the worker grew to 150 MB answering every 10 seconds
        if ($req.procs -or $req.windowsOf) {
            $all = [System.Diagnostics.Process]::GetProcesses()
            try {
                if ($req.procs) {
                    $set = New-Object 'System.Collections.Generic.SortedSet[string]'
                    foreach ($p in $all) { [void]$set.Add(($p.ProcessName + '.exe').ToLowerInvariant()) }
                    $out.names = @($set)
                }
                if ($req.windowsOf) {
                    $wanted = @($req.windowsOf | ForEach-Object { "$_".ToLowerInvariant() })
                    $rows = New-Object System.Collections.ArrayList
                    foreach ($p in $all) {
                        $name = $p.ProcessName.ToLowerInvariant()
                        if ($wanted -notcontains $name) { continue }
                        $title = $p.MainWindowTitle
                        if ($title) { [void]$rows.Add(@{ proc = "$name.exe"; title = $title }) }
                    }
                    $out.windows = @($rows)
                }
            } finally {
                foreach ($p in $all) { $p.Dispose() }
            }
        }
        if ($req.fg) { $out.fg = Get-Foreground }
        if ($req.paths) {
            $rows = New-Object System.Collections.ArrayList
            foreach ($name in $req.paths) {
                foreach ($p in [System.Diagnostics.Process]::GetProcessesByName("$name")) {
                    $exe = ''
                    try { $exe = $p.MainModule.FileName } catch {}
                    if (-not $exe) { $exe = (Get-CimInstance Win32_Process -Filter "ProcessId=$($p.Id)").ExecutablePath }
                    [void]$rows.Add(@{ name = $p.ProcessName; pid = $p.Id; path = "$exe" })
                    $p.Dispose()
                }
            }
            $out.found = @($rows)
        }
        Send $out
        $served++
        # Collected after each answer: a few ms, and the worker stays small instead of growing
        [System.GC]::Collect()
        [System.GC]::WaitForPendingFinalizers()
    } catch {
        Send @{ id = $id; error = "$($_.Exception.Message)" }
    }
}
