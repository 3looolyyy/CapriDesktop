# Capri's hands for Fortnite: one PowerShell that stays open and turns one JSON line into keyboard
# and mouse input (SendInput with scan codes, which games read; virtual keys alone are ignored by
# most of them).
#
# In  (stdin, one JSON per line):
#   { id, op: "key",     key: "w", down: true|false }        press or release a key
#   { id, op: "tap",     key: "e", ms: 80 }                   press, wait, release
#   { id, op: "move",    dx: 120, dy: 0, steps: 6 }           relative mouse move (turns the camera)
#   { id, op: "button",  button: "left"|"right", down: true|false }
#   { id, op: "click",   button: "left"|"right", x: 100, y: 200 }   pointer to a screen point, click
#   { id, op: "release" }                                     lets go of every key and button held
#   { id, op: "focus",   process: "FortniteClient-Win64-Shipping" }
#   { id, op: "fg" }                                          process name of the window in front
#   { id, op: "held",    key: "e" }                           is the player holding that key now
# Out (stdout, one JSON per line): { id, ok, fg? } and, any time, { abort: true } when F8 is pressed

$ErrorActionPreference = 'Stop'

$code = @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class CapriFortniteInput {
    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)]
    struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public INPUTUNION u; }

    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);

    const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
    const uint KEYEVENTF_EXTENDEDKEY = 0x1, KEYEVENTF_KEYUP = 0x2, KEYEVENTF_SCANCODE = 0x8;
    const uint MOUSEEVENTF_MOVE = 0x1, LEFTDOWN = 0x2, LEFTUP = 0x4, RIGHTDOWN = 0x8, RIGHTUP = 0x10;

    // Set-1 scan codes; the high byte 0xE0 marks an extended key
    static readonly Dictionary<string, int> Scan = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase) {
        {"esc",0x01},{"1",0x02},{"2",0x03},{"3",0x04},{"4",0x05},{"5",0x06},{"6",0x07},{"7",0x08},{"8",0x09},{"9",0x0A},{"0",0x0B},
        {"tab",0x0F},{"q",0x10},{"w",0x11},{"e",0x12},{"r",0x13},{"t",0x14},{"y",0x15},{"u",0x16},{"i",0x17},{"o",0x18},{"p",0x19},
        {"enter",0x1C},{"ctrl",0x1D},{"a",0x1E},{"s",0x1F},{"d",0x20},{"f",0x21},{"g",0x22},{"h",0x23},{"j",0x24},{"k",0x25},{"l",0x26},
        {"shift",0x2A},{"z",0x2C},{"x",0x2D},{"c",0x2E},{"v",0x2F},{"b",0x30},{"n",0x31},{"m",0x32},{"alt",0x38},{"space",0x39},
        {"capslock",0x3A},{"f1",0x3B},{"f2",0x3C},{"f3",0x3D},{"f4",0x3E},{"f5",0x3F},{"f6",0x40},{"f7",0x41},{"f9",0x43},{"f10",0x44},
        {"up",0xE048},{"left",0xE04B},{"right",0xE04D},{"down",0xE050}
    };

    static readonly HashSet<string> held = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    static bool leftHeld, rightHeld;
    public static readonly object OutLock = new object();

    static void Send(INPUT input) {
        SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT)));
    }

    public static bool Key(string key, bool down) {
        int code;
        if (!Scan.TryGetValue(key, out code)) return false;
        INPUT input = new INPUT { type = INPUT_KEYBOARD };
        input.u.ki.wScan = (ushort)(code & 0xFF);
        input.u.ki.dwFlags = KEYEVENTF_SCANCODE | (down ? 0 : KEYEVENTF_KEYUP) | ((code & 0xE000) != 0 ? KEYEVENTF_EXTENDEDKEY : 0);
        Send(input);
        lock (held) { if (down) held.Add(key); else held.Remove(key); }
        return true;
    }

    public static void Move(int dx, int dy, int steps) {
        // In small steps, like a hand: one huge jump is clamped or smoothed away by many games
        steps = Math.Max(1, steps);
        int sentX = 0, sentY = 0;
        for (int i = 1; i <= steps; i++) {
            int x = (int)Math.Round((double)dx * i / steps) - sentX;
            int y = (int)Math.Round((double)dy * i / steps) - sentY;
            sentX += x; sentY += y;
            INPUT input = new INPUT { type = INPUT_MOUSE };
            input.u.mi.dx = x; input.u.mi.dy = y; input.u.mi.dwFlags = MOUSEEVENTF_MOVE;
            Send(input);
            if (i < steps) Thread.Sleep(8);
        }
    }

    public static void Button(string button, bool down) {
        bool right = button == "right";
        INPUT input = new INPUT { type = INPUT_MOUSE };
        input.u.mi.dwFlags = right ? (down ? RIGHTDOWN : RIGHTUP) : (down ? LEFTDOWN : LEFTUP);
        Send(input);
        if (right) rightHeld = down; else leftHeld = down;
    }

    public static void Click(string button, int x, int y) {
        if (x >= 0 && y >= 0) { SetCursorPos(x, y); Thread.Sleep(60); }
        Button(button, true); Thread.Sleep(70); Button(button, false);
    }

    public static void ReleaseAll() {
        string[] keys;
        lock (held) { keys = new string[held.Count]; held.CopyTo(keys); }
        foreach (string k in keys) Key(k, false);
        if (leftHeld) Button("left", false);
        if (rightHeld) Button("right", false);
    }

    // Whether the player is holding a key right now (counting chests while they play)
    public static bool IsDown(string key) {
        int vk = key.Length == 1 ? (int)char.ToUpperInvariant(key[0]) : key == "space" ? 0x20 : key == "shift" ? 0x10 : 0;
        return vk != 0 && (GetAsyncKeyState(vk) & 0x8000) != 0;
    }

    public static string Foreground() {
        try {
            uint pid; GetWindowThreadProcessId(GetForegroundWindow(), out pid);
            return Process.GetProcessById((int)pid).ProcessName;
        } catch { return ""; }
    }

    public static bool Focus(string processName) {
        foreach (Process p in Process.GetProcessesByName(processName)) {
            IntPtr h = p.MainWindowHandle;
            if (h == IntPtr.Zero) continue;
            if (IsIconic(h)) ShowWindow(h, 9);
            // Windows only lets the app in front hand the focus over; an Alt tap counts as user input
            Key("alt", true); Key("alt", false);
            SetForegroundWindow(h);
            Thread.Sleep(150);
            return string.Equals(Foreground(), processName, StringComparison.OrdinalIgnoreCase);
        }
        return false;
    }

    // F8 is the emergency stop: let go of everything here, at once, and tell the app
    public static void WatchAbortKey() {
        Thread t = new Thread(() => {
            bool was = false;
            while (true) {
                bool down = (GetAsyncKeyState(0x77) & 0x8000) != 0;
                if (down && !was) {
                    ReleaseAll();
                    lock (OutLock) { Console.Out.WriteLine("{\"abort\":true}"); Console.Out.Flush(); }
                }
                was = down;
                Thread.Sleep(30);
            }
        });
        t.IsBackground = true;
        t.Start();
    }
}
"@

Add-Type -TypeDefinition $code -Language CSharp
[CapriFortniteInput]::SetProcessDPIAware() | Out-Null
[CapriFortniteInput]::WatchAbortKey()

function Write-Out($obj) {
    $json = $obj | ConvertTo-Json -Compress
    [System.Threading.Monitor]::Enter([CapriFortniteInput]::OutLock)
    try { [Console]::Out.WriteLine($json); [Console]::Out.Flush() } finally { [System.Threading.Monitor]::Exit([CapriFortniteInput]::OutLock) }
}

Write-Out @{ ready = $true }

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if (-not $line.Trim()) { continue }
    $req = $null
    try {
        $req = $line | ConvertFrom-Json
        $out = @{ id = $req.id; ok = $true }
        switch ([string]$req.op) {
            'key'     { $out.ok = [CapriFortniteInput]::Key([string]$req.key, [bool]$req.down) }
            'tap'     {
                $ms = if ($req.ms) { [int]$req.ms } else { 80 }
                $out.ok = [CapriFortniteInput]::Key([string]$req.key, $true)
                Start-Sleep -Milliseconds $ms
                [CapriFortniteInput]::Key([string]$req.key, $false) | Out-Null
            }
            'move'    { [CapriFortniteInput]::Move([int]$req.dx, [int]$req.dy, $(if ($req.steps) { [int]$req.steps } else { 6 })) }
            'button'  { [CapriFortniteInput]::Button([string]$req.button, [bool]$req.down) }
            'click'   { [CapriFortniteInput]::Click([string]$req.button, $(if ($null -ne $req.x) { [int]$req.x } else { -1 }), $(if ($null -ne $req.y) { [int]$req.y } else { -1 })) }
            'release' { [CapriFortniteInput]::ReleaseAll() }
            'focus'   { $out.ok = [CapriFortniteInput]::Focus([string]$req.process) }
            'fg'      { $out.fg = [CapriFortniteInput]::Foreground() }
            'held'    { $out.held = [CapriFortniteInput]::IsDown([string]$req.key) }
            default   { $out.ok = $false; $out.error = "unknown op $($req.op)" }
        }
        Write-Out $out
    } catch {
        Write-Out @{ id = $(if ($req) { $req.id } else { 0 }); ok = $false; error = $_.Exception.Message }
    }
}
[CapriFortniteInput]::ReleaseAll()
