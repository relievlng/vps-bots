// The Screens page's helper. One copy runs in each Windows session, as that session's user (a scheduled task that
// server/lib/screens.ts sets up), because a program can only see the screen of the session it runs in.
// While the page is open somewhere (the panel keeps touching the "viewing" file in the screens folder), it saves a
// JPEG of the screen there up to 10 times a second and shows a tray icon, so the person knows their screen is being viewed.
// It also takes mouse and keyboard input from the panel ("Take control") over a named pipe that only Administrators and
// SYSTEM can open, named after a secret in a file only this user and Administrators can read (so nobody else can pose
// as this helper and receive what's typed).
// Compiled by Add-Type (C# 5: no string interpolation or ?.).
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace VpsManager
{
    public static class ScreenAgent
    {
        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CURSORINFO info);
        [DllImport("user32.dll")] static extern bool DrawIcon(IntPtr hdc, int x, int y, IntPtr icon);

        [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);

        [StructLayout(LayoutKind.Sequential)]
        struct CURSORINFO { public int cbSize; public int flags; public IntPtr hCursor; public Point pt; }

        [StructLayout(LayoutKind.Sequential)]
        struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)]
        struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Explicit)]
        struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
        [StructLayout(LayoutKind.Sequential)]
        struct INPUT { public int type; public InputUnion u; }

        const int MaxWidth = 1600;
        const int FrameMs = 100; // up to 10 frames a second while someone's watching

        [STAThread]
        public static void Main(string[] args)
        {
            if (args.Length < 1) return;
            string dir = args[0];
            bool first;
            using (var mutex = new Mutex(true, "Local\\VpsManagerScreenAgent", out first))
            {
                if (!first) return;
                try { SetProcessDPIAware(); } catch { }
                int session = Process.GetCurrentProcess().SessionId;
                // The panel makes this file and lets this user write it (a file the helper made itself could belong to
                // the Administrators group, which this unelevated helper can't write)
                string shot = Path.Combine(dir, session + "-" + Environment.UserName + ".jpg");
                string flag = Path.Combine(dir, "viewing");
                var codec = ImageCodecInfo.GetImageEncoders().First(c => c.FormatID == ImageFormat.Jpeg.Guid);
                var quality = new EncoderParameters(1);
                quality.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 70L);
                // Set by the capture thread, read by the tray icon's timer on the UI thread
                bool viewing = false;
                var capture = new Thread(() =>
                {
                    var clock = new Stopwatch();
                    while (true)
                    {
                        clock.Restart();
                        bool now = false;
                        try { now = (DateTime.UtcNow - File.GetLastWriteTimeUtc(flag)).TotalSeconds < 15; } catch { }
                        viewing = now;
                        // Fails while the session is disconnected or locked: there's no screen to copy then
                        if (now) { try { Capture(shot, codec, quality); } catch { } }
                        int wait = (now ? FrameMs : 1000) - (int)clock.ElapsedMilliseconds;
                        Thread.Sleep(Math.Max(10, wait));
                    }
                });
                capture.IsBackground = true;
                capture.Start();
                string keyFile = Path.Combine(dir, session + "-" + Environment.UserName + ".key");
                var input = new Thread(() => InputLoop(keyFile));
                input.IsBackground = true;
                input.Start();
                var icon = new NotifyIcon { Icon = SystemIcons.Information, Text = "VPS Manager: an admin is viewing or controlling this screen", Visible = false };
                var timer = new System.Windows.Forms.Timer { Interval = 500 };
                timer.Tick += (s, e) => { if (icon.Visible != viewing) icon.Visible = viewing; };
                timer.Start();
                Application.ApplicationExit += (s, e) => { icon.Visible = false; icon.Dispose(); };
                Application.Run();
            }
        }

        static void Capture(string shot, ImageCodecInfo codec, EncoderParameters quality)
        {
            Rectangle r = SystemInformation.VirtualScreen;
            if (r.Width <= 0 || r.Height <= 0) return;
            var jpeg = new MemoryStream();
            using (var full = new Bitmap(r.Width, r.Height, PixelFormat.Format24bppRgb))
            {
                using (var g = Graphics.FromImage(full))
                {
                    g.CopyFromScreen(r.Left, r.Top, 0, 0, r.Size, CopyPixelOperation.SourceCopy);
                    DrawCursor(g, r);
                }
                if (r.Width > MaxWidth)
                {
                    int h = (int)Math.Round(r.Height * (double)MaxWidth / r.Width);
                    using (var small = new Bitmap(MaxWidth, h, PixelFormat.Format24bppRgb))
                    {
                        using (var g = Graphics.FromImage(small))
                        {
                            g.InterpolationMode = InterpolationMode.HighQualityBilinear;
                            g.DrawImage(full, 0, 0, MaxWidth, h);
                        }
                        small.Save(jpeg, codec, quality);
                    }
                }
                else full.Save(jpeg, codec, quality);
            }
            // Locked while it's written, so the panel never reads half a picture (it keeps the last one meanwhile)
            using (var f = new FileStream(shot, FileMode.Create, FileAccess.Write, FileShare.None))
                f.Write(jpeg.GetBuffer(), 0, (int)jpeg.Length);
        }

        // ---- input from the panel ------------------------------------------------------------------------------------
        static void InputLoop(string keyFile)
        {
            var security = new PipeSecurity();
            security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), PipeAccessRights.FullControl, AccessControlType.Allow));
            security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), PipeAccessRights.FullControl, AccessControlType.Allow));
            security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
            while (true)
            {
                string key = null;
                try { key = File.ReadAllText(keyFile).Trim(); } catch { }
                if (key == null || !Regex.IsMatch(key, "^[0-9a-f]{32}$")) { Thread.Sleep(3000); continue; }
                try
                {
                    // InOut although nothing is sent back: the panel (Node) opens pipes for reading and writing
                    using (var pipe = new NamedPipeServerStream("vps-manager-input-" + key, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.None, 4096, 4096, security))
                    {
                        pipe.WaitForConnection();
                        // Read by hand: Node sends empty writes, which a StreamReader takes for the end of the stream
                        var buf = new byte[4096];
                        string pending = "";
                        while (true)
                        {
                            int n = pipe.Read(buf, 0, buf.Length);
                            if (n == 0)
                            {
                                if (!pipe.IsConnected) break;
                                continue;
                            }
                            pending += System.Text.Encoding.UTF8.GetString(buf, 0, n);
                            int nl;
                            while ((nl = pending.IndexOf('\n')) >= 0)
                            {
                                string line = pending.Substring(0, nl).TrimEnd('\r');
                                pending = pending.Substring(nl + 1);
                                try { Handle(line); } catch { }
                            }
                        }
                    }
                }
                catch { Thread.Sleep(1000); }
            }
        }

        // One event per line: "m x y" (0..1 across the screen), "d b" / "u b" (button 0 left, 1 middle, 2 right),
        // "w delta", "kd vk" / "ku vk" (virtual key down / up), "c codepoint" (type a character)
        static void Handle(string line)
        {
            string[] p = line.Split(' ');
            var inv = CultureInfo.InvariantCulture;
            if (p[0] == "m" && p.Length == 3)
            {
                Rectangle r = SystemInformation.VirtualScreen;
                double x = Math.Max(0, Math.Min(1, double.Parse(p[1], inv)));
                double y = Math.Max(0, Math.Min(1, double.Parse(p[2], inv)));
                SetCursorPos(r.Left + (int)Math.Round(x * (r.Width - 1)), r.Top + (int)Math.Round(y * (r.Height - 1)));
            }
            else if ((p[0] == "d" || p[0] == "u") && p.Length == 2)
            {
                int b = int.Parse(p[1], inv);
                uint[] down = { 0x0002, 0x0020, 0x0008 };
                uint[] up = { 0x0004, 0x0040, 0x0010 };
                if (b < 0 || b > 2) return;
                Mouse(p[0] == "d" ? down[b] : up[b], 0);
            }
            else if (p[0] == "w" && p.Length == 2)
            {
                Mouse(0x0800, Math.Max(-1200, Math.Min(1200, int.Parse(p[1], inv))));
            }
            else if ((p[0] == "kd" || p[0] == "ku") && p.Length == 2)
            {
                int vk = int.Parse(p[1], inv);
                if (vk <= 0 || vk > 254) return;
                uint flags = p[0] == "ku" ? 0x0002u : 0u;
                if ((vk >= 33 && vk <= 46) || vk == 91 || vk == 92 || vk == 93 || vk == 111 || vk == 144 || vk == 163 || vk == 165) flags |= 0x0001; // extended keys
                Key((ushort)vk, 0, flags);
            }
            else if (p[0] == "c" && p.Length == 2)
            {
                int cp = int.Parse(p[1], inv);
                if (cp < 32 || cp > 0x10FFFF) return;
                foreach (char ch in char.ConvertFromUtf32(cp))
                {
                    Key(0, ch, 0x0004);
                    Key(0, ch, 0x0004 | 0x0002);
                }
            }
        }

        static void Mouse(uint flags, int data)
        {
            var i = new INPUT { type = 0 };
            i.u.mi.dwFlags = flags;
            i.u.mi.mouseData = unchecked((uint)data);
            SendInput(1, new[] { i }, Marshal.SizeOf(typeof(INPUT)));
        }

        static void Key(ushort vk, ushort scan, uint flags)
        {
            var i = new INPUT { type = 1 };
            i.u.ki.wVk = vk;
            i.u.ki.wScan = scan;
            i.u.ki.dwFlags = flags;
            SendInput(1, new[] { i }, Marshal.SizeOf(typeof(INPUT)));
        }

        static void DrawCursor(Graphics g, Rectangle screen)
        {
            var ci = new CURSORINFO();
            ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
            if (!GetCursorInfo(ref ci) || (ci.flags & 1) == 0 || ci.hCursor == IntPtr.Zero) return;
            IntPtr hdc = g.GetHdc();
            try { DrawIcon(hdc, ci.pt.X - screen.Left, ci.pt.Y - screen.Top, ci.hCursor); }
            finally { g.ReleaseHdc(hdc); }
        }
    }
}
