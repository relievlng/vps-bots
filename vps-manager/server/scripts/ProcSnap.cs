// Fast process list for Bot Control: one NtQuerySystemInformation call instead of a WMI query (about 1 ms vs. 150+ ms
// and a PowerShell start). Compiled once by the panel (data\procsnap-*.exe, C# 5 for Windows PowerShell's Add-Type).
//   - As a program: every line on stdin prints the process list as one line of JSON (the panel keeps one running).
//   - As a library: helpers.ps1 loads it and calls [BotControl.ProcSnap]::List() for Stop-ProcessTree and friends.
// Command lines and paths are read once per process (they don't change) and remembered until it exits.
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace BotControl
{
    public class ProcInfo
    {
        public int ProcessId;
        public int ParentProcessId;
        public string Name;
        public string CommandLine;
        public string ExecutablePath;
        public DateTime CreationDate;   // local time, like Win32_Process
        public long StartedMs;          // Unix ms
        public long CpuTime;            // user + kernel, 100 ns units
        public long PrivateBytes;
    }

    public static class ProcSnap
    {
        [DllImport("ntdll.dll")]
        static extern int NtQuerySystemInformation(int infoClass, IntPtr buffer, int length, out int returnLength);

        [DllImport("ntdll.dll")]
        static extern int NtQueryInformationProcess(IntPtr process, int infoClass, IntPtr buffer, int length, out int returnLength);

        [DllImport("kernel32.dll")]
        static extern IntPtr OpenProcess(int access, bool inherit, int pid);

        [DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder name, ref int size);

        const int SystemProcessInformation = 5;
        const int ProcessCommandLineInformation = 60;
        const int PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        const int STATUS_INFO_LENGTH_MISMATCH = unchecked((int)0xC0000004);
        const int STATUS_BUFFER_OVERFLOW = unchecked((int)0x80000005);
        const int STATUS_BUFFER_TOO_SMALL = unchecked((int)0xC0000023);
        const long UNIX_EPOCH_FILETIME = 116444736000000000L;

        class Extra { public long Created; public string Cmd; public string Exe; }
        static readonly Dictionary<int, Extra> known = new Dictionary<int, Extra>();
        static int bufferSize = 1 << 20;

        public static List<ProcInfo> List()
        {
            if (IntPtr.Size != 8) throw new PlatformNotSupportedException("ProcSnap needs 64-bit Windows");
            IntPtr buffer = IntPtr.Zero;
            for (int attempt = 0; ; attempt++)
            {
                int needed;
                buffer = Marshal.AllocHGlobal(bufferSize);
                int status = NtQuerySystemInformation(SystemProcessInformation, buffer, bufferSize, out needed);
                if (status == 0) break;
                Marshal.FreeHGlobal(buffer);
                buffer = IntPtr.Zero;
                if (status == STATUS_INFO_LENGTH_MISMATCH && attempt < 5) { bufferSize = Math.Max(bufferSize * 2, needed + 65536); continue; }
                throw new InvalidOperationException("NtQuerySystemInformation failed: 0x" + status.ToString("X8"));
            }

            List<ProcInfo> list = new List<ProcInfo>(512);
            HashSet<int> seen = new HashSet<int>();
            lock (known)
            {
                try
                {
                    long offset = 0;
                    while (true)
                    {
                        IntPtr p = new IntPtr(buffer.ToInt64() + offset);
                        // SYSTEM_PROCESS_INFORMATION, x64 layout
                        int next = Marshal.ReadInt32(p, 0);
                        long created = Marshal.ReadInt64(p, 32);
                        long userTime = Marshal.ReadInt64(p, 40);
                        long kernelTime = Marshal.ReadInt64(p, 48);
                        int nameBytes = Marshal.ReadInt16(p, 56) & 0xFFFF;
                        IntPtr nameBuffer = Marshal.ReadIntPtr(p, 64);
                        int pid = (int)Marshal.ReadIntPtr(p, 80).ToInt64();
                        int parent = (int)Marshal.ReadIntPtr(p, 88).ToInt64();
                        long privateBytes = Marshal.ReadIntPtr(p, 200).ToInt64();

                        string name;
                        if (nameBytes > 0 && nameBuffer != IntPtr.Zero) name = Marshal.PtrToStringUni(nameBuffer, nameBytes / 2);
                        else name = pid == 0 ? "System Idle Process" : "System";

                        Extra extra;
                        if (!known.TryGetValue(pid, out extra) || extra.Created != created)
                        {
                            extra = new Extra();
                            extra.Created = created;
                            ReadDetails(pid, extra);
                            known[pid] = extra;
                        }
                        seen.Add(pid);

                        ProcInfo info = new ProcInfo();
                        info.ProcessId = pid;
                        info.ParentProcessId = parent;
                        info.Name = name;
                        info.CommandLine = extra.Cmd;
                        info.ExecutablePath = extra.Exe;
                        info.CreationDate = created > 0 ? DateTime.FromFileTime(created) : DateTime.MinValue;
                        info.StartedMs = created > 0 ? (created - UNIX_EPOCH_FILETIME) / 10000 : 0;
                        info.CpuTime = userTime + kernelTime;
                        info.PrivateBytes = privateBytes;
                        list.Add(info);

                        if (next == 0) break;
                        offset += next;
                    }
                }
                finally
                {
                    Marshal.FreeHGlobal(buffer);
                }
                List<int> gone = new List<int>();
                foreach (int id in known.Keys) if (!seen.Contains(id)) gone.Add(id);
                foreach (int id in gone) known.Remove(id);
            }
            return list;
        }

        static void ReadDetails(int pid, Extra extra)
        {
            if (pid <= 4) return;
            IntPtr handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (handle == IntPtr.Zero) return;
            try
            {
                StringBuilder path = new StringBuilder(1024);
                int size = path.Capacity;
                if (QueryFullProcessImageNameW(handle, 0, path, ref size)) extra.Exe = path.ToString(0, size);
                extra.Cmd = ReadCommandLine(handle);
            }
            finally
            {
                CloseHandle(handle);
            }
        }

        static string ReadCommandLine(IntPtr handle)
        {
            int size = 4096;
            for (int attempt = 0; attempt < 5; attempt++)
            {
                IntPtr buffer = Marshal.AllocHGlobal(size);
                try
                {
                    int needed;
                    int status = NtQueryInformationProcess(handle, ProcessCommandLineInformation, buffer, size, out needed);
                    if (status == 0)
                    {
                        // UNICODE_STRING { USHORT Length; USHORT MaximumLength; PWSTR Buffer } pointing into our buffer
                        int bytes = Marshal.ReadInt16(buffer, 0) & 0xFFFF;
                        IntPtr text = Marshal.ReadIntPtr(buffer, 8);
                        return bytes > 0 && text != IntPtr.Zero ? Marshal.PtrToStringUni(text, bytes / 2) : "";
                    }
                    if (status == STATUS_INFO_LENGTH_MISMATCH || status == STATUS_BUFFER_OVERFLOW || status == STATUS_BUFFER_TOO_SMALL)
                    {
                        size = Math.Max(size * 2, needed + 16);
                        continue;
                    }
                    return null;
                }
                finally
                {
                    Marshal.FreeHGlobal(buffer);
                }
            }
            return null;
        }

        public static string Json()
        {
            List<ProcInfo> list = List();
            StringBuilder sb = new StringBuilder(list.Count * 220);
            sb.Append('[');
            for (int i = 0; i < list.Count; i++)
            {
                ProcInfo p = list[i];
                if (i > 0) sb.Append(',');
                sb.Append("{\"p\":").Append(p.ProcessId.ToString())
                  .Append(",\"pp\":").Append(p.ParentProcessId.ToString())
                  .Append(",\"n\":"); Str(sb, p.Name);
                sb.Append(",\"c\":"); Str(sb, p.CommandLine);
                sb.Append(",\"e\":"); Str(sb, p.ExecutablePath);
                sb.Append(",\"t\":").Append(p.StartedMs.ToString())
                  .Append(",\"m\":").Append(p.PrivateBytes.ToString())
                  .Append(",\"cpu\":").Append(p.CpuTime.ToString())
                  .Append('}');
            }
            sb.Append(']');
            return sb.ToString();
        }

        static void Str(StringBuilder sb, string s)
        {
            if (s == null) { sb.Append("null"); return; }
            sb.Append('"');
            foreach (char ch in s)
            {
                switch (ch)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (ch < 0x20 || (ch >= 0xD800 && ch <= 0xDFFF)) sb.Append("\\u").Append(((int)ch).ToString("x4"));
                        else sb.Append(ch);
                        break;
                }
            }
            sb.Append('"');
        }

        public static void Main()
        {
            StreamWriter output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
            TextReader input = Console.In;
            string line;
            while ((line = input.ReadLine()) != null)
            {
                string result;
                try { result = Json(); }
                catch (Exception e) { StringBuilder err = new StringBuilder("{\"error\":"); Str(err, e.Message); result = err.Append('}').ToString(); }
                output.Write(result);
                output.Write('\n');
                output.Flush();
            }
        }
    }
}
