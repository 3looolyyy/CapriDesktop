# Capri's hands for Fortnite: one PowerShell that stays open and turns one JSON line into keyboard
# and mouse input (SendInput with scan codes, which games read; virtual keys alone are ignored by
# most of them). It also records what the player does (Raw Input, the same thing the game reads)
# and plays it back with the same timing.
#
# In  (stdin, one JSON per line):
#   { id, op: "key",      key: "w", down: true|false }        press or release a key ("#18" = scan code 18)
#   { id, op: "tap",      key: "e", ms: 80 }                   press, wait, release
#   { id, op: "move",     dx: 120, dy: 0, steps: 6 }           relative mouse move (turns the camera)
#   { id, op: "button",   button: "left"|"right", down: true|false }
#   { id, op: "click",    button: "left"|"right", x: 100, y: 200 }   pointer to a screen point, click
#   { id, op: "release" }                                      lets go of every key and button held
#   { id, op: "focus",    process: "FortniteClient-Win64-Shipping" }
#   { id, op: "fg" }                                           process name of the window in front
#   { id, op: "held",     key: "e" }                           is the player holding that key now
#   { id, op: "recStart" } / { id, op: "recTime" } / { id, op: "recStop" }   record the player
#   { id, op: "play",     data: "...", process: "..." }       plays a recording; answers when it ends
#   { id, op: "playStop" }                                     cuts a playback short
#
# Recordings are one string, events split by ";":  t,K,scan,1|0  t,M,dx,dy  t,B,l|r,1|0  t,W,delta
# (t = ms since the start; scan codes with 0xE000 set are extended keys)
#
# Out (stdout, one JSON per line): { id, ok, ... } and, any time, { abort: true } on F8 and
# { hotkey: "f9" } on F9.

$ErrorActionPreference = 'Stop'

$code = @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class CapriFortniteInput {
    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)]
    struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public INPUTUNION u; }
    [StructLayout(LayoutKind.Sequential)]
    public struct RAWINPUTDEVICE { public ushort usUsagePage; public ushort usUsage; public uint dwFlags; public IntPtr hwndTarget; }
    [StructLayout(LayoutKind.Sequential)]
    struct RAWINPUTHEADER { public uint dwType; public uint dwSize; public IntPtr hDevice; public IntPtr wParam; }

    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out WinRect r);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
    public struct WinRect { public int L, T, R, B; }
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool RegisterRawInputDevices(RAWINPUTDEVICE[] devices, uint count, uint size);
    [DllImport("user32.dll")] static extern uint GetRawInputData(IntPtr hRawInput, uint command, IntPtr data, ref uint size, uint headerSize);
    [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
    [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);

    const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
    const uint KEYEVENTF_EXTENDEDKEY = 0x1, KEYEVENTF_KEYUP = 0x2, KEYEVENTF_SCANCODE = 0x8;
    const uint MOUSEEVENTF_MOVE = 0x1, LEFTDOWN = 0x2, LEFTUP = 0x4, RIGHTDOWN = 0x8, RIGHTUP = 0x10, WHEEL = 0x800;

    // Set-1 scan codes; 0xE000 marks an extended key
    static readonly Dictionary<string, int> Scan = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase) {
        {"esc",0x01},{"1",0x02},{"2",0x03},{"3",0x04},{"4",0x05},{"5",0x06},{"6",0x07},{"7",0x08},{"8",0x09},{"9",0x0A},{"0",0x0B},
        {"tab",0x0F},{"q",0x10},{"w",0x11},{"e",0x12},{"r",0x13},{"t",0x14},{"y",0x15},{"u",0x16},{"i",0x17},{"o",0x18},{"p",0x19},
        {"enter",0x1C},{"ctrl",0x1D},{"a",0x1E},{"s",0x1F},{"d",0x20},{"f",0x21},{"g",0x22},{"h",0x23},{"j",0x24},{"k",0x25},{"l",0x26},
        {"shift",0x2A},{"z",0x2C},{"x",0x2D},{"c",0x2E},{"v",0x2F},{"b",0x30},{"n",0x31},{"m",0x32},{"alt",0x38},{"space",0x39},
        {"capslock",0x3A},{"f1",0x3B},{"f2",0x3C},{"f3",0x3D},{"f4",0x3E},{"f5",0x3F},{"f6",0x40},{"f7",0x41},{"f10",0x44},
        {"up",0xE048},{"left",0xE04B},{"right",0xE04D},{"down",0xE050}
    };
    const int SCAN_F8 = 0x42, SCAN_F9 = 0x43;

    static readonly HashSet<int> held = new HashSet<int>();
    static bool leftHeld, rightHeld;
    public static readonly object OutLock = new object();

    public static void WriteLine(string json) {
        lock (OutLock) { Console.Out.WriteLine(json); Console.Out.Flush(); }
    }

    static void Send(INPUT input) {
        SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT)));
    }

    public static int CodeOf(string key) {
        int code;
        if (key.StartsWith("#")) return int.TryParse(key.Substring(1), out code) ? code : -1;
        return Scan.TryGetValue(key, out code) ? code : -1;
    }

    public static bool KeyCode(int code, bool down) {
        if (code <= 0) return false;
        INPUT input = new INPUT { type = INPUT_KEYBOARD };
        input.u.ki.wScan = (ushort)(code & 0xFF);
        input.u.ki.dwFlags = KEYEVENTF_SCANCODE | (down ? 0 : KEYEVENTF_KEYUP) | ((code & 0xE000) != 0 ? KEYEVENTF_EXTENDEDKEY : 0);
        Send(input);
        lock (held) { if (down) held.Add(code); else held.Remove(code); }
        return true;
    }

    public static bool Key(string key, bool down) { return KeyCode(CodeOf(key), down); }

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

    // Wheel notches with the pointer at a point (zooming the map)
    public static void WheelAt(int notches, int x, int y) {
        if (x >= 0 && y >= 0) { SetCursorPos(x, y); Thread.Sleep(60); }
        int delta = notches < 0 ? -120 : 120;
        for (int i = 0; i < Math.Abs(notches); i++) { Wheel(delta); Thread.Sleep(40); }
    }

    static void Wheel(int delta) {
        INPUT input = new INPUT { type = INPUT_MOUSE };
        input.u.mi.mouseData = unchecked((uint)delta); input.u.mi.dwFlags = WHEEL;
        Send(input);
    }

    public static void Button(string button, bool down) {
        bool right = button == "right" || button == "r";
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
        int[] codes;
        lock (held) { codes = new int[held.Count]; held.CopyTo(codes); }
        foreach (int c in codes) KeyCode(c, false);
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
            // Everything she reads off the screen assumes the game fills it: a window (after Alt+Tab,
            // say) goes back to full screen with Alt+Enter
            WinRect r;
            if (GetWindowRect(h, out r) && (r.R - r.L < GetSystemMetrics(0) - 8 || r.B - r.T < GetSystemMetrics(1) - 8)) {
                Key("alt", true); Key("enter", true); Thread.Sleep(40); Key("enter", false); Key("alt", false);
                Thread.Sleep(1500);
            }
            return string.Equals(Foreground(), processName, StringComparison.OrdinalIgnoreCase);
        }
        return false;
    }

    // ---------- hotkeys: F8 stops everything, F9 starts/stops a recording ----------

    public static void WatchHotkeys() {
        Thread t = new Thread(() => {
            bool was8 = false, was9 = false;
            while (true) {
                bool down8 = (GetAsyncKeyState(0x77) & 0x8000) != 0;
                bool down9 = (GetAsyncKeyState(0x78) & 0x8000) != 0;
                if (down8 && !was8) {
                    playAbort = true;
                    ReleaseAll();
                    WriteLine("{\"abort\":true}");
                }
                if (down9 && !was9) WriteLine("{\"hotkey\":\"f9\"}");
                was8 = down8; was9 = down9;
                Thread.Sleep(30);
            }
        });
        t.IsBackground = true;
        t.Start();
    }

    // ---------- recording (Raw Input, only real devices: her own SendInput has no device) ----------

    class RawSink : NativeWindow {
        public RawSink() {
            CreateHandle(new CreateParams());
            RAWINPUTDEVICE[] d = new RAWINPUTDEVICE[2];
            d[0].usUsagePage = 1; d[0].usUsage = 2; d[0].dwFlags = 0x100; d[0].hwndTarget = Handle; // mouse, in the background too
            d[1].usUsagePage = 1; d[1].usUsage = 6; d[1].dwFlags = 0x100; d[1].hwndTarget = Handle; // keyboard
            sinkHandle = Handle;
            sinkRegistered = RegisterRawInputDevices(d, 2, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE)));
            if (!sinkRegistered) sinkError = Marshal.GetLastWin32Error();
        }
        protected override void WndProc(ref Message m) {
            if (m.Msg == 0x00FF) OnRaw(m.LParam);
            base.WndProc(ref m);
        }
    }

    static Thread sinkThread;
    static volatile bool recording;
    static readonly Stopwatch recClock = new Stopwatch();
    static readonly StringBuilder rec = new StringBuilder();
    static readonly HashSet<int> recKeysDown = new HashSet<int>();
    static int pdx, pdy;
    // Diagnostics: raw messages seen, from no device (injected), and the last error
    public static int rawSeen, rawInjected, rawErrors, rawKeys, rawMouse, rawButtons, polledKeys;
    public static string rawLastError = "";
    public static string usedSources = "";
    static long lastFlush;

    static IntPtr sinkHandle;
    static bool sinkRegistered;
    static int sinkError;
    public static string SinkInfo() { return "thread=" + (sinkThread != null) + " hwnd=" + sinkHandle + " registered=" + sinkRegistered + " err=" + sinkError; }

    static void EnsureSink() {
        if (sinkThread != null) return;
        ManualResetEvent ready = new ManualResetEvent(false);
        sinkThread = new Thread(() => {
            new RawSink();
            InstallMouseHook();
            ready.Set();
            Application.Run();
        });
        sinkThread.IsBackground = true;
        sinkThread.SetApartmentState(ApartmentState.STA);
        sinkThread.Start();
        ready.WaitOne(5000);
    }

    static void Add(long t, string ev) {
        if (rec.Length > 0) rec.Append(';');
        rec.Append(t.ToString(CultureInfo.InvariantCulture)).Append(',').Append(ev);
    }

    static void FlushMove(long t) {
        if (pdx != 0 || pdy != 0) Add(t, "M," + pdx + "," + pdy);
        pdx = 0; pdy = 0; lastFlush = t;
    }

    static void OnRaw(IntPtr lParam) {
        if (!recording) return;
        rawSeen++;
        try { OnRawInner(lParam); } catch (Exception ex) { rawErrors++; rawLastError = ex.GetType().Name + ": " + ex.Message; }
    }

    static void OnRawInner(IntPtr lParam) {
        uint hs = (uint)Marshal.SizeOf(typeof(RAWINPUTHEADER));
        uint size = 0;
        GetRawInputData(lParam, 0x10000003, IntPtr.Zero, ref size, hs);
        if (size == 0) return;
        IntPtr buf = Marshal.AllocHGlobal((int)size);
        try {
            if (GetRawInputData(lParam, 0x10000003, buf, ref size, hs) != size) return;
            uint type = (uint)Marshal.ReadInt32(buf, 0);
            IntPtr device = Marshal.ReadIntPtr(buf, 8);
            // No device: injected, or a real device behind a software layer (G Hub, Synapse, some drivers).
            // She sends nothing while recording, so it's all the player's
            if (device == IntPtr.Zero) rawInjected++;
            int off = (int)hs;
            lock (rec) {
                long t = recClock.ElapsedMilliseconds;
                if (type == 0) {
                    ushort flags = (ushort)Marshal.ReadInt16(buf, off);
                    ushort bf = (ushort)Marshal.ReadInt16(buf, off + 4);
                    short bd = Marshal.ReadInt16(buf, off + 6);
                    int lx = Marshal.ReadInt32(buf, off + 12);
                    int ly = Marshal.ReadInt32(buf, off + 16);
                    rawMouse++;
                    if ((flags & 1) == 0) { pdx += lx; pdy += ly; }
                    if (bf != 0) {
                        rawButtons++;
                        FlushMove(t);
                        if ((bf & 0x1) != 0) Add(t, "B,l,1");
                        if ((bf & 0x2) != 0) Add(t, "B,l,0");
                        if ((bf & 0x4) != 0) Add(t, "B,r,1");
                        if ((bf & 0x8) != 0) Add(t, "B,r,0");
                        if ((bf & 0x400) != 0) Add(t, "W," + bd);
                    } else if (t - lastFlush >= 15) FlushMove(t);
                } else if (type == 1) {
                    ushort make = (ushort)Marshal.ReadInt16(buf, off);
                    ushort kf = (ushort)Marshal.ReadInt16(buf, off + 2);
                    if (make == 0 || make == SCAN_F8 || make == SCAN_F9) return;
                    int code = make | ((kf & 2) != 0 ? 0xE000 : 0);
                    bool down = (kf & 1) == 0;
                    if (down && recKeysDown.Contains(code)) return; // auto-repeat
                    if (!down && !recKeysDown.Contains(code)) return;
                    if (down) recKeysDown.Add(code); else recKeysDown.Remove(code);
                    rawKeys++;
                    FlushMove(t);
                    Add(t, "K," + code + "," + (down ? 1 : 0));
                }
            }
        } finally { Marshal.FreeHGlobal(buf); }
    }

    public static void RecStart() {
        EnsureSink();
        lock (rec) {
            rec.Length = 0; recKeysDown.Clear(); pdx = 0; pdy = 0; lastFlush = 0;
            rawSeen = 0; rawInjected = 0; rawErrors = 0; rawKeys = 0; rawMouse = 0; rawButtons = 0; polledKeys = 0; rawLastError = "";
            polled.Clear();
            lock (hooked) hooked.Clear();
            hdx = 0; hdy = 0; hookMoves = 0; hookFlush = 0; usedSources = "";
            recClock.Restart();
            recording = true;
        }
        StartPolling();
    }

    // Backup for keys and clicks: the key state read every 5 ms, used only if Raw Input got none
    struct Polled { public long t; public string ev; }
    static readonly List<Polled> polled = new List<Polled>();
    static readonly int[] PollVks = BuildPollVks();
    static int[] BuildPollVks() {
        List<int> v = new List<int>();
        for (int c = 0x41; c <= 0x5A; c++) v.Add(c);           // A-Z
        for (int c = 0x30; c <= 0x39; c++) v.Add(c);           // 0-9
        foreach (int c in new int[] { 0x20, 0xA0, 0xA2, 0xA4, 0x09, 0x1B, 0x14, 0x70, 0x71, 0x72, 0x73, 0x74, 0x75 }) v.Add(c); // space, lshift, lctrl, lalt, tab, esc, caps, F1-F6
        return v.ToArray();
    }

    static void StartPolling() {
        Thread t = new Thread(() => {
            timeBeginPeriod(1);
            bool[] was = new bool[PollVks.Length];
            bool wasL = false, wasR = false;
            while (recording) {
                long now = recClock.ElapsedMilliseconds;
                for (int i = 0; i < PollVks.Length; i++) {
                    bool down = (GetAsyncKeyState(PollVks[i]) & 0x8000) != 0;
                    if (down == was[i]) continue;
                    was[i] = down;
                    int scan = (int)MapVirtualKey((uint)PollVks[i], 0);
                    if (scan == 0) continue;
                    lock (polled) { polled.Add(new Polled { t = now, ev = "K," + scan + "," + (down ? 1 : 0) }); polledKeys++; }
                }
                bool l = (GetAsyncKeyState(0x01) & 0x8000) != 0, r = (GetAsyncKeyState(0x02) & 0x8000) != 0;
                if (l != wasL) { wasL = l; lock (polled) polled.Add(new Polled { t = now, ev = "B,l," + (l ? 1 : 0) }); }
                if (r != wasR) { wasR = r; lock (polled) polled.Add(new Polled { t = now, ev = "B,r," + (r ? 1 : 0) }); }
                Thread.Sleep(5);
            }
        });
        t.IsBackground = true;
        t.Start();
    }

    // ---------- low-level mouse hook: movement when the game keeps Raw Input to itself ----------

    [StructLayout(LayoutKind.Sequential)]
    struct MSLLHOOKSTRUCT { public int x; public int y; public uint mouseData; public uint flags; public uint time; public IntPtr extra; }
    delegate IntPtr HookProc(int code, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int idHook, HookProc fn, IntPtr mod, uint thread);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);
    [StructLayout(LayoutKind.Sequential)] struct PT { public int X; public int Y; }
    [DllImport("user32.dll", EntryPoint = "GetCursorPos")] static extern bool GetCursorPt(out PT p);

    static HookProc hookProc; // kept alive: the hook calls it from native code
    static IntPtr hookHandle;
    static readonly List<Polled> hooked = new List<Polled>();
    static int hdx, hdy, hookMoves;
    static long hookFlush;

    // Called on the sink thread (it has the message loop the hook needs)
    static void InstallMouseHook() {
        hookProc = (code, wParam, lParam) => {
            if (code >= 0 && recording && (long)wParam == 0x0200) {
                MSLLHOOKSTRUCT m = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                // Where it's going minus where it is: the move, even when the game pins the cursor in the middle
                PT cur; GetCursorPt(out cur);
                hdx += m.x - cur.X; hdy += m.y - cur.Y;
                long t = recClock.ElapsedMilliseconds;
                if (t - hookFlush >= 15 && (hdx != 0 || hdy != 0)) {
                    lock (hooked) { hooked.Add(new Polled { t = t, ev = "M," + hdx + "," + hdy }); hookMoves++; }
                    hdx = 0; hdy = 0; hookFlush = t;
                }
            }
            return CallNextHookEx(hookHandle, code, wParam, lParam);
        };
        hookHandle = SetWindowsHookEx(14, hookProc, GetModuleHandle(null), 0);
    }

    public static string HookInfo() { return "hook=" + (hookHandle != IntPtr.Zero) + " moves=" + hookMoves; }

    static int CountKind(List<Polled> list, char kind) {
        int n = 0;
        lock (list) foreach (Polled p in list) if (p.ev[0] == kind) n++;
        return n;
    }

    // For each kind of input, the source that caught the most of it: Raw Input, the polled key
    // state (keys, clicks) or the mouse hook (movement). Fortnite in a match keeps Raw Input to itself
    static string Merge(string raw) {
        List<Polled> rawList = new List<Polled>();
        foreach (string item in raw.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries)) {
            int comma = item.IndexOf(',');
            rawList.Add(new Polled { t = long.Parse(item.Substring(0, comma), CultureInfo.InvariantCulture), ev = item.Substring(comma + 1) });
        }
        bool pollKeys = CountKind(polled, 'K') > CountKind(rawList, 'K') * 2;
        bool pollButtons = CountKind(polled, 'B') > CountKind(rawList, 'B') * 2;
        bool hookMove = CountKind(hooked, 'M') > CountKind(rawList, 'M') * 2;
        usedSources = "keys=" + (pollKeys ? "poll" : "raw") + " buttons=" + (pollButtons ? "poll" : "raw") + " move=" + (hookMove ? "hook" : "raw");
        List<Polled> all = new List<Polled>();
        foreach (Polled p in rawList) {
            char k = p.ev[0];
            if ((k == 'K' && pollKeys) || (k == 'B' && pollButtons) || (k == 'M' && hookMove)) continue;
            all.Add(p);
        }
        lock (polled) foreach (Polled p in polled) if ((p.ev[0] == 'K' && pollKeys) || (p.ev[0] == 'B' && pollButtons)) all.Add(p);
        if (hookMove) lock (hooked) all.AddRange(hooked);
        // Stable sort by time
        List<Polled> sorted = new List<Polled>();
        foreach (Polled p in all) {
            int at = sorted.Count;
            while (at > 0 && sorted[at - 1].t > p.t) at--;
            sorted.Insert(at, p);
        }
        StringBuilder sb = new StringBuilder();
        foreach (Polled p in sorted) {
            if (sb.Length > 0) sb.Append(';');
            sb.Append(p.t.ToString(CultureInfo.InvariantCulture)).Append(',').Append(p.ev);
        }
        return sb.ToString();
    }

    public static long RecTime() { return recording ? recClock.ElapsedMilliseconds : -1; }

    public static string RecStop() {
        lock (rec) {
            long t = recClock.ElapsedMilliseconds;
            FlushMove(t);
            // Keys still held when it stopped are let go at the end, so a playback never leaves one pressed
            foreach (int c in recKeysDown) Add(t, "K," + c + ",0");
            recKeysDown.Clear();
            recording = false;
            Thread.Sleep(20);
            return Merge(rec.ToString());
        }
    }

    // ---------- playback ----------

    static volatile bool playAbort;
    static volatile bool playing;

    public static bool Play(string data, string processName, int replyId) {
        if (playing) return false;
        playing = true;
        playAbort = false;
        Thread t = new Thread(() => {
            bool ok = true;
            HashSet<int> keys = new HashSet<int>();
            bool lHeld = false, rHeld = false;
            try {
                timeBeginPeriod(1);
                string[] items = data.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
                Stopwatch clock = Stopwatch.StartNew();
                long paused = 0;
                foreach (string item in items) {
                    string[] p = item.Split(',');
                    long at = long.Parse(p[0], CultureInfo.InvariantCulture);
                    while (clock.ElapsedMilliseconds - paused < at) {
                        if (playAbort) break;
                        Thread.Sleep(1);
                    }
                    if (playAbort) { ok = false; break; }
                    // Never into another window: let go, wait for Fortnite, press again what was held
                    if (!string.IsNullOrEmpty(processName) && !string.Equals(Foreground(), processName, StringComparison.OrdinalIgnoreCase)) {
                        long lost = clock.ElapsedMilliseconds;
                        ReleaseAll();
                        while (!playAbort && !string.Equals(Foreground(), processName, StringComparison.OrdinalIgnoreCase)) Thread.Sleep(100);
                        if (playAbort) { ok = false; break; }
                        Thread.Sleep(300);
                        foreach (int c in keys) KeyCode(c, true);
                        if (lHeld) Button("left", true);
                        if (rHeld) Button("right", true);
                        paused += clock.ElapsedMilliseconds - lost;
                    }
                    switch (p[1]) {
                        case "K": {
                            int code = int.Parse(p[2]); bool down = p[3] == "1";
                            KeyCode(code, down);
                            if (down) keys.Add(code); else keys.Remove(code);
                            break;
                        }
                        case "M": Move(int.Parse(p[2]), int.Parse(p[3]), 1); break;
                        case "B": { bool down = p[3] == "1"; Button(p[2], down); if (p[2] == "r") rHeld = down; else lHeld = down; break; }
                        case "W": Wheel(int.Parse(p[2])); break;
                    }
                }
            } catch (Exception) { ok = false; }
            finally {
                foreach (int c in keys) KeyCode(c, false);
                if (lHeld) Button("left", false);
                if (rHeld) Button("right", false);
                playing = false;
                WriteLine("{\"id\":" + replyId + ",\"ok\":" + (ok ? "true" : "false") + ",\"played\":true}");
            }
        });
        t.IsBackground = true;
        t.Start();
        return true;
    }

    public static void PlayStop() { playAbort = true; }
}
"@

Add-Type -TypeDefinition $code -Language CSharp -ReferencedAssemblies System.Windows.Forms
[CapriFortniteInput]::SetProcessDPIAware() | Out-Null
[CapriFortniteInput]::WatchHotkeys()

function Write-Out($obj) {
    [CapriFortniteInput]::WriteLine(($obj | ConvertTo-Json -Compress))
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
        # Some answers are written elsewhere ("continue" inside a switch only leaves the switch)
        $answered = $false
        switch ([string]$req.op) {
            'key'      { $out.ok = [CapriFortniteInput]::Key([string]$req.key, [bool]$req.down) }
            'tap'      {
                $ms = if ($req.ms) { [int]$req.ms } else { 80 }
                $out.ok = [CapriFortniteInput]::Key([string]$req.key, $true)
                Start-Sleep -Milliseconds $ms
                [CapriFortniteInput]::Key([string]$req.key, $false) | Out-Null
            }
            'move'     { [CapriFortniteInput]::Move([int]$req.dx, [int]$req.dy, $(if ($req.steps) { [int]$req.steps } else { 6 })) }
            'button'   { [CapriFortniteInput]::Button([string]$req.button, [bool]$req.down) }
            'click'    { [CapriFortniteInput]::Click([string]$req.button, $(if ($null -ne $req.x) { [int]$req.x } else { -1 }), $(if ($null -ne $req.y) { [int]$req.y } else { -1 })) }
            'release'  { [CapriFortniteInput]::ReleaseAll() }
            'wheel'    { [CapriFortniteInput]::WheelAt([int]$req.notches, $(if ($null -ne $req.x) { [int]$req.x } else { -1 }), $(if ($null -ne $req.y) { [int]$req.y } else { -1 })) }
            'focus'    { $out.ok = [CapriFortniteInput]::Focus([string]$req.process) }
            'fg'       { $out.fg = [CapriFortniteInput]::Foreground() }
            'held'     { $out.held = [CapriFortniteInput]::IsDown([string]$req.key) }
            'recStart' { [CapriFortniteInput]::RecStart() }
            'recTime'  { $out.t = [CapriFortniteInput]::RecTime() }
            'recStop'  {
                # Built by hand: a long recording through ConvertTo-Json is slow
                $data = [CapriFortniteInput]::RecStop()
                $diag = @{ seen = [CapriFortniteInput]::rawSeen; injected = [CapriFortniteInput]::rawInjected; keys = [CapriFortniteInput]::rawKeys; mouse = [CapriFortniteInput]::rawMouse; buttons = [CapriFortniteInput]::rawButtons; polledKeys = [CapriFortniteInput]::polledKeys; errors = [CapriFortniteInput]::rawErrors; lastError = [CapriFortniteInput]::rawLastError; sink = [CapriFortniteInput]::SinkInfo(); hook = [CapriFortniteInput]::HookInfo(); used = [CapriFortniteInput]::usedSources } | ConvertTo-Json -Compress
                [CapriFortniteInput]::WriteLine('{"id":' + [int]$req.id + ',"ok":true,"diag":' + $diag + ',"data":"' + $data + '"}')
                $answered = $true
            }
            'play'     {
                # The answer comes from the playback thread when it ends
                if ([CapriFortniteInput]::Play([string]$req.data, [string]$req.process, [int]$req.id)) { $answered = $true }
                else { $out.ok = $false; $out.error = 'already playing' }
            }
            'playStop' { [CapriFortniteInput]::PlayStop() }
            default    { $out.ok = $false; $out.error = "unknown op $($req.op)" }
        }
        if (-not $answered) { Write-Out $out }
    } catch {
        Write-Out @{ id = $(if ($req) { $req.id } else { 0 }); ok = $false; error = $_.Exception.Message }
    }
}
[CapriFortniteInput]::ReleaseAll()
