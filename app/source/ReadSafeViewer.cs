// ReadSafe Viewer - desktop app.
//
// Opens a .md file in the HTML viewer (viewer.html) inside the program's own window, using Microsoft's
// WebView2 control. The page and its libraries are resources of the signed ReadSafeViewer.Content.dll
// (no loose script files); at every start the program checks its own signature, the Content DLL's (same
// certificate) and Microsoft's on the WebView2 files. The page lives at a private address (https://mdviewer.example) that exists only inside
// this window: every request it makes is intercepted and answered in-process. There is no web server
// and no network port at all.
//
// Build: build.ps1 (uses the C# compiler that ships with Windows / .NET Framework 4, plus the WebView2
// SDK files in ..\Setup Scripts\webview2), which also builds and signs the Content DLL.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.AccessControl;
using System.Security.Cryptography.X509Certificates;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

[assembly: AssemblyTitle("Markdown Viewer (WebView2, preview only)")]
[assembly: AssemblyProduct("ReadSafe Viewer")]
[assembly: AssemblyDescription("Previews Markdown files with figures, math and diagrams. Never runs code from a document.")]
[assembly: AssemblyCompany("Markdown Viewer")]
[assembly: AssemblyCopyright("Copyright (c) 2026 Shaimaa Said Soltan - MIT License")]
// The program's own calls into Windows DLLs (user32, kernel32, advapi32, wintrust) load them from System32
// only, never from the program's folder or anywhere else on the search path.
[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
[assembly: AssemblyVersion("1.16.0.0")]
[assembly: AssemblyFileVersion("1.16.0.0")]
[assembly: AssemblyInformationalVersion("1.16.0")]

static class Program
{
    const string AppName = "ReadSafe Viewer";
    const string DataFolder = "ReadSafeViewer";     // %APPDATA% (settings) and %LOCALAPPDATA% (browser data)
    const string AppVersion = "1.16.0";
    // Exists only inside this program's windows. Not a .local name: Windows would first spend ~2 s
    // looking for a device called "mdviewer" on the local network before the page could load.
    const string PrivateHost = "https://mdviewer.example";

    // Page files: resources of the signed Content DLL (named by their path, e.g. "lib/katex/katex.min.js").
    const string ContentDll = "ReadSafeViewer.Content.dll";
    static readonly string[] AppFiles = { "viewer.html", "viewer.js", "marked.min.js", "favicon_readme.png" };
    static readonly string[] MicrosoftFiles = { "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll" };

    // Documents the viewer shows (listed in the file list): Markdown, tables, JSON, Excel, XML, notebooks, source
    // code, config and text. Every one of them is handed to the page as plain text (or, for .xlsx, as bytes the
    // page unpacks) - never as HTML or script, so nothing in them can run; code is only shown.
    static readonly HashSet<string> DocTypes = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".md", ".markdown", ".mdown", ".mkd", ".csv", ".tsv", ".json", ".jsonl", ".ndjson", ".xlsx",
        ".xml", ".xsd", ".xsl", ".xslt", ".config", ".csproj", ".vbproj", ".fsproj", ".props", ".targets", ".resx", ".nuspec", ".ipynb",
        ".ps1", ".psm1", ".psd1", ".py", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".cs", ".java", ".kt", ".sql", ".sh", ".bash",
        ".bat", ".cmd", ".c", ".h", ".cpp", ".hpp", ".cc", ".go", ".rs", ".rb", ".php", ".swift", ".vb", ".r", ".lua", ".pl",
        ".html", ".htm", ".css", ".scss", ".less", ".vue", ".diff", ".patch", ".tex", ".latex", ".mmd", ".mermaid",
        ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".properties", ".env", ".editorconfig", ".gitignore", ".gitattributes", ".npmrc",
        ".txt", ".text", ".log", ".out", ".rst", ".pdf", ".eml"
    };
    static readonly HashSet<string> MediaTypes = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".ico", ".svg",
        ".mp4", ".webm", ".mp3", ".wav", ".ogg"
    };
    // Preview only: the only files handed out from disk are these. Programs, archives, Office files other
    // than .xlsx etc. are refused (403) even if a document links to them.
    static readonly HashSet<string> ServedTypes = new HashSet<string>(DocTypes.Concat(MediaTypes), StringComparer.OrdinalIgnoreCase);
    static readonly HashSet<string> SkipDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        { "node_modules", ".git", ".venv", "venv", "__pycache__", "bin", "obj" };

    // Largest file handed out from disk (it is read into memory whole): text and SVG, and media.
    static readonly HashSet<string> TextTypes = new HashSet<string>(DocTypes.Where(e => e != ".xlsx" && e != ".pdf" && e != ".eml").Concat(new[] { ".svg" }), StringComparer.OrdinalIgnoreCase);
    const long MaxTextBytes = 50L << 20, MaxMediaBytes = 200L << 20;

    // Bundled libraries: only these file types, and only from inside the lib folder.
    static readonly HashSet<string> LibTypes = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".js", ".mjs", ".css", ".woff2", ".woff", ".ttf" };

    static string appDir;

    // Each window's read boundary is the containing Git worktree, or the parent of the document folder when
    // there is no worktree. Hold the resolved directory open for the lifetime of every window sharing this
    // scope: later requests must not be able to redirect the boundary by replacing its path with a junction.
    sealed class DocScope
    {
        public readonly string File, Dir, RepoRoot, AllowRoot, RealAllowRoot;
        readonly SafeFileHandle rootHandle;
        readonly object referenceLock = new object();
        readonly bool immortal;
        int references;
        bool disposed;
        public static readonly DocScope None = new DocScope(null, null, null, null, null, null, true);

        DocScope(string file, string dir, string repoRoot, string allowRoot, SafeFileHandle rootHandle, string realAllowRoot, bool immortal = false)
        {
            File = file; Dir = dir; RepoRoot = repoRoot; AllowRoot = allowRoot;
            this.rootHandle = rootHandle;
            RealAllowRoot = realAllowRoot;
            this.immortal = immortal;
        }

        public static DocScope For(string file)
        {
            if (file == null) return None;
            string dir = Path.GetDirectoryName(file);
            string git = FindGitRoot(dir);
            if (git != null && TooBroad(git)) git = null;       // e.g. a home folder kept in Git (dotfiles)
            // Allow one level up so "../images/x.png" from a docs folder still works - but never up to a whole
            // drive or user profile (a file in Downloads would otherwise let the page read the profile's .env,
            // .npmrc, .ini… files); then the document's own folder is the boundary.
            DirectoryInfo parent = Directory.GetParent(dir);
            string allowRoot = git ?? (parent != null && !TooBroad(parent.FullName) ? parent.FullName : dir);
            SafeFileHandle root = null;
            string realRoot = null;
            try
            {
                root = CreateFileW(allowRoot, 0, 0x1 | 0x2, IntPtr.Zero, 3,
                                   0x02000000 /* BACKUP_SEMANTICS */, IntPtr.Zero);
                if (!root.IsInvalid) realRoot = RealPath(root);
                if (root.IsInvalid || realRoot == null) { root.Dispose(); root = null; }
            }
            catch { if (root != null) root.Dispose(); root = null; }
            return new DocScope(file, dir, git ?? dir, allowRoot, root, realRoot);
        }

        // A drive root, the user's profile or a folder above it (C:\Users), or the Windows folder.
        static bool TooBroad(string folder)
        {
            string f = folder.TrimEnd('\\') + "\\";
            if (Path.GetPathRoot(f).TrimEnd('\\') + "\\" == f) return true;
            foreach (Environment.SpecialFolder s in new[] { Environment.SpecialFolder.UserProfile, Environment.SpecialFolder.Windows })
            {
                string special = Environment.GetFolderPath(s);
                if (special.Length > 0 && (special.TrimEnd('\\') + "\\").StartsWith(f, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        public bool HasPinnedRoot
        {
            get { return rootHandle != null && !rootHandle.IsInvalid && !rootHandle.IsClosed && RealAllowRoot != null; }
        }

        public bool Acquire()
        {
            if (immortal) return true;
            lock (referenceLock)
            {
                if (disposed) return false;
                references++;
                return true;
            }
        }

        public void Release()
        {
            if (immortal) return;
            SafeFileHandle close = null;
            lock (referenceLock)
            {
                if (disposed || references == 0) return;
                references--;
                if (references == 0) { disposed = true; close = rootHandle; }
            }
            if (close != null) close.Dispose();
        }

        public string StartUrl
        {
            get { return AppBase + "viewer.html" + (File != null ? "?file=" + Uri.EscapeDataString(ToWeb(File)) : ""); }
        }
    }

    // Random per-run token every page address must start with.
    static readonly string Token = RandomHex(16);
    // Request header only the viewer's own script sends (fetch can add it; pictures, styles and links cannot).
    const string PageHeader = "X-Markdown-Viewer";
    static string AppBase { get { return PrivateHost + "/" + Token + "/app/"; } }

    [STAThread]
    static int Main(string[] args)
    {
        try
        {
            appDir = AppDomain.CurrentDomain.BaseDirectory;
            ProtectDllLoading();
            // Before anything is loaded from the WebView2 files or the Content DLL.
            string problem = CheckElevation() ?? CheckStartupHooks() ?? CheckFolder() ?? CheckSignatures();
            if (problem != null)
            {
                MessageBox.Show(problem, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
            try { RepairRegistrations(Application.ExecutablePath); } catch { }
            try { CatchUnexpectedErrors(); } catch { }
            return Run(args);
        }
        catch (Exception ex)
        {
            MessageBox.Show(ex.Message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    // Kept out of Main so that nothing from the WebView2 files is loaded before CheckSignatures has run.
    [MethodImpl(MethodImplOptions.NoInlining)]
    static int Run(string[] args)
    {
        try { SetProcessDPIAware(); } catch { }
        Application.EnableVisualStyles();

        string startFile = null;
        foreach (string a in args)
        {
            if (a == "--about")
            {
                ShowAboutWindow();      // a short-lived window of its own; never takes over the running viewer
                return 0;
            }
            if (startFile == null) startFile = Path.GetFullPath(a);
        }

        if (startFile != null && !File.Exists(startFile))
        {
            MessageBox.Show("File not found:\n" + startFile, AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 1;
        }

        // One viewer per user and Windows session: if one is already running, it opens the document (or comes
        // to the front) and this copy ends. Only if the running copy cannot be verified does this copy run on
        // its own, so the viewer is never blocked (see SingleInstance).
        if (!SingleInstance.TryBecomeFirst())
        {
            int handed = SingleInstance.Forward(startFile);
            if (handed == 1) return 0;
            if (handed == 0)
            {
                // The running viewer (verified) said no: not a file type it shows, or too many requests at once.
                MessageBox.Show("Markdown Viewer is already running and did not open this file:\n" + startFile +
                                "\n\nIt opens Markdown, text, picture, video and audio files.", AppName,
                                MessageBoxButtons.OK, MessageBoxIcon.Information);
                return 1;
            }
        }

        ViewerApp app = new ViewerApp();
        app.Open(DocScope.For(startFile));
        SingleInstance.Listen(app);
        Application.Run(app);
        return 0;
    }

    // All viewer windows of this process. The process ends when the last one closes.
    sealed class ViewerApp : ApplicationContext
    {
        const int MaxWindows = 20;
        readonly List<ViewerForm> windows = new List<ViewerForm>();
        readonly Control invoker = new Control();     // runs requests from other copies on this (the window) thread

        public ViewerApp() { invoker.CreateControl(); IntPtr h = invoker.Handle; }

        public void Open(DocScope scope) { Show(new ViewerForm(scope.StartUrl, scope, this)); }

        public void Show(ViewerForm form)
        {
            if (windows.Count >= MaxWindows) { form.Dispose(); BringToFront(); return; }
            windows.Add(form);
            form.FormClosed += (s, e) => { windows.Remove(form); if (windows.Count == 0) { LocalSpeech.Shutdown(); ExitThread(); } };
            form.Show();
            form.Activate();
        }

        public void BringToFront()
        {
            if (windows.Count == 0) return;
            ViewerForm f = windows[windows.Count - 1];
            if (f.WindowState == FormWindowState.Minimized) f.WindowState = FormWindowState.Normal;
            f.Activate();
        }

        // From the listener thread: a document (or null: just come to the front) a second copy handed over.
        public void Request(string file)
        {
            try { invoker.BeginInvoke((Action)(() => { if (file == null) BringToFront(); else Open(DocScope.For(file)); })); }
            catch { }
        }
    }

    // ------------------------------------------------------------------ one viewer at a time
    //
    // The first viewer of a user in a Windows session holds a named mutex (in the session's own "Local\"
    // namespace) and listens on a named pipe. A second copy - a double-click on another .md, the Start menu -
    // hands its document over the pipe and ends. The pipe is the only way into the running viewer, so:
    //  - only this user can open it, and never from the network (deny Network, allow only this user's SID);
    //  - the viewer accepts a request only from a process that is this same program (same file), which has
    //    passed all its start-up checks before it connects; anything else is ignored;
    //  - the second copy hands over its document only after checking that the other end is this same program,
    //    so a look-alike pipe (created first by something else) learns nothing; it connects at "identification"
    //    level, so the other end can never act as this user through the pipe;
    //  - a request is one document path, at most 8 KB, read with a time limit; it must be an existing file of a
    //    type the viewer shows; at most 5 requests in 5 seconds and 20 windows are accepted.
    // If any of this fails, the second copy simply runs on its own - the viewer is never blocked.
    static class SingleInstance
    {
        const int MaxRequestBytes = 8192;
        static System.Threading.Mutex mutex;          // held for the life of the first viewer
        static readonly Queue<DateTime> recent = new Queue<DateTime>();

        static string Name
        {
            get
            {
                string sid = WindowsIdentity.GetCurrent().User.Value;
                return "ReadSafeViewer." + Process.GetCurrentProcess().SessionId + "." + sid;
            }
        }

        public static bool TryBecomeFirst()
        {
            bool createdNew;
            try { mutex = new System.Threading.Mutex(true, @"Local\" + Name, out createdNew); }
            catch { return true; }                    // cannot tell: run on our own
            if (!createdNew) { mutex.Dispose(); mutex = null; }
            return createdNew;
        }

        // Second copy: hand the document (null: just "come to the front") to the running viewer.
        // 1 = handed over; 0 = the verified running viewer refused it; -1 = no verified viewer could be reached.
        public static int Forward(string file)
        {
            try
            {
                using (NamedPipeClientStream pipe = new NamedPipeClientStream(".", Name, PipeDirection.InOut,
                           PipeOptions.None, TokenImpersonationLevel.Identification))
                {
                    pipe.Connect(3000);
                    uint serverPid;
                    if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out serverPid) || !IsThisProgram((int)serverPid)) return -1;
                    try { AllowSetForegroundWindow((int)serverPid); } catch { }     // so the new window can come to the front
                    byte[] body = Encoding.UTF8.GetBytes(file ?? "");
                    if (body.Length > MaxRequestBytes) return 0;
                    byte[] length = BitConverter.GetBytes(body.Length);
                    pipe.Write(length, 0, 4);
                    pipe.Write(body, 0, body.Length);
                    pipe.Flush();
                    int answer = pipe.ReadByte();
                    return answer == 1 ? 1 : answer == 0 ? 0 : -1;
                }
            }
            catch { return -1; }
        }

        // First viewer: answer requests from second copies on a background thread.
        public static void Listen(ViewerApp app)
        {
            if (mutex == null) return;                // not the first viewer (a verified one could not be reached)
            System.Threading.Thread t = new System.Threading.Thread(() => Serve(app));
            t.IsBackground = true;
            t.Start();
        }

        static void Serve(ViewerApp app)
        {
            PipeSecurity security = new PipeSecurity();
            security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null), PipeAccessRights.FullControl, AccessControlType.Deny));
            security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
            while (true)
            {
                NamedPipeServerStream pipe;
                // One instance only: if the name is already taken (something else created it first), creating it
                // fails and this viewer simply stops listening - a second copy then cannot verify it and runs alone.
                try { pipe = new NamedPipeServerStream(Name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.None, 0, 0, security); }
                catch (Exception ex) { LogError(ex); return; }
                using (pipe)
                {
                    try
                    {
                        pipe.WaitForConnection();
                        // A client that connects and then sends nothing is cut off after 3 seconds.
                        using (new System.Threading.Timer(_ => { try { pipe.Dispose(); } catch { } }, null, 3000, System.Threading.Timeout.Infinite))
                        {
                            uint clientPid;
                            if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle, out clientPid) || !IsThisProgram((int)clientPid)) continue;
                            byte[] length = ReadExactly(pipe, 4);
                            int n = length == null ? -1 : BitConverter.ToInt32(length, 0);
                            if (n < 0 || n > MaxRequestBytes) continue;
                            byte[] body = n == 0 ? new byte[0] : ReadExactly(pipe, n);
                            if (body == null) continue;
                            string file = n == 0 ? null : Encoding.UTF8.GetString(body);
                            bool ok = Allowed() && (file == null || IsViewable(file));
                            if (ok) app.Request(file == null ? null : Path.GetFullPath(file));
                            pipe.WriteByte((byte)(ok ? 1 : 0));
                            pipe.Flush();
                        }
                    }
                    catch { }
                }
            }
        }

        static byte[] ReadExactly(Stream s, int count)
        {
            byte[] buffer = new byte[count];
            int read = 0;
            while (read < count)
            {
                int r = s.Read(buffer, read, count - read);
                if (r <= 0) return null;
                read += r;
            }
            return buffer;
        }

        // At most 5 requests in 5 seconds.
        static bool Allowed()
        {
            DateTime now = DateTime.UtcNow;
            while (recent.Count > 0 && (now - recent.Peek()).TotalSeconds > 5) recent.Dequeue();
            if (recent.Count >= 5) return false;
            recent.Enqueue(now);
            return true;
        }

        // An existing local or network file of a type the viewer shows - nothing else is opened.
        internal static bool IsViewable(string file)
        {
            try
            {
                if (string.IsNullOrEmpty(file) || file.IndexOf('\0') >= 0 || !Path.IsPathRooted(file)) return false;
                if (file.StartsWith(@"\\.\", StringComparison.Ordinal) || file.StartsWith(@"\\?\", StringComparison.Ordinal)) return false;
                string full = Path.GetFullPath(file);
                return ServedTypes.Contains(Path.GetExtension(full)) && File.Exists(full);
            }
            catch { return false; }
        }

        // The process with this id runs this very program file (not a copy elsewhere, not another program).
        internal static bool IsThisProgram(int pid)
        {
            string other = ViewerForm.ProcessPath(pid);
            if (other == null) return false;
            string a = RealPath(other), b = RealPath(Application.ExecutablePath);
            return a != null && b != null && string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint pid);
        [DllImport("user32.dll")]
        static extern bool AllowSetForegroundWindow(int pid);
    }

    // ------------------------------------------------------------------ signatures

    class SignatureInfo
    {
        public int Status = unchecked((int)0x800B0100);     // TRUST_E_NOSIGNATURE
        public string Subject, Thumbprint;
        // The file is exactly as it was signed. A certificate made on this PC is not in Windows' trusted
        // list (untrusted root), but the check of the file's contents is the same.
        public bool Intact
        {
            get { return Subject != null && (Status == 0 || Status == unchecked((int)0x800B0109) || Status == unchecked((int)0x800B010A)); }
        }
        public bool Trusted { get { return Status == 0; } }
        public string Signer
        {
            get
            {
                if (Subject == null) return null;
                Match m = Regex.Match(Subject, @"CN=(""[^""]*""|[^,]*)");
                return m.Success ? m.Groups[1].Value.Trim('"') : Subject;
            }
        }
    }

    static SignatureInfo signature;          // this program's, after a successful check

    // Windows' DLL-loading rules for this process, from here on: system DLLs from System32 before any copy
    // in the program's folder, never from a network share or from files written by low-integrity
    // (sandboxed) processes, and never from the current folder or PATH. The legacy ways other programs push
    // a DLL into every process are switched off too: AppInit_DLLs, global window hooks, legacy (non-TSF)
    // input methods and Winsock layered providers.
    static void ProtectDllLoading()
    {
        try { SetDefaultDllDirectories(0x1000); } catch { }        // LOAD_LIBRARY_SEARCH_DEFAULT_DIRS
        try
        {
            // ProcessImageLoadPolicy: NoRemoteImages | NoLowMandatoryLabelImages | PreferSystem32Images
            int flags = 0x1 | 0x2 | 0x4;
            SetProcessMitigationPolicy(10, ref flags, (IntPtr)4);
        }
        catch { }
        try
        {
            // ProcessExtensionPointDisablePolicy: DisableExtensionPoints
            int flags = 0x1;
            SetProcessMitigationPolicy(6, ref flags, (IntPtr)4);
        }
        catch { }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetDefaultDllDirectories(uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetProcessMitigationPolicy(int policy, ref int buffer, IntPtr length);

    // A document viewer never needs administrator rights. Started elevated by accident (a .md opened from
    // an administrator prompt or another elevated program) while a normal start is possible, it refuses.
    // With User Account Control off there is no normal start to fall back on, so it runs as it is.
    static string CheckElevation()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008 /* TOKEN_QUERY */, out token)) return null;
        try
        {
            int type, size;
            if (GetTokenInformation(token, 18 /* TokenElevationType */, out type, 4, out size) && type == 2 /* Full */)
                return AppName + " was started with administrator rights. It never needs them, and a document\n" +
                       "should not be viewed with them.\n\nOpen the file again normally (double-click it in File Explorer).";
        }
        finally { CloseHandle(token); }
        return null;
    }

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetTokenInformation(IntPtr token, int infoClass, out int info, int length, out int returned);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr h);

    // .NET Framework loads a profiler DLL (COR_ENABLE_PROFILING / COR_PROFILER) or an AppDomain manager
    // (APPDOMAIN_MANAGER_ASM / _TYPE) named by environment variables into any .NET program at start. Neither
    // has a place in this app: if one is set, it refuses to go on. (DOTNET_STARTUP_HOOKS is a .NET Core
    // feature; .NET Framework never reads it.)
    static string CheckStartupHooks()
    {
        List<string> found = new List<string>();
        foreach (System.Collections.DictionaryEntry e in Environment.GetEnvironmentVariables())
        {
            string name = ((string)e.Key).ToUpperInvariant(), value = (e.Value as string ?? "").Trim();
            if (value.Length == 0) continue;
            if ((name == "COR_ENABLE_PROFILING" || name == "COMPLUS_ENABLEPROFILING") && value != "0") found.Add(e.Key as string);
            else if (name.StartsWith("COR_PROFILER", StringComparison.Ordinal) || name.StartsWith("APPDOMAIN_MANAGER_", StringComparison.Ordinal))
                found.Add(e.Key as string);
        }
        if (found.Count == 0) return null;
        found.Sort(StringComparer.OrdinalIgnoreCase);
        return "These settings would make .NET load extra code into " + AppName + ":\n\n  " + string.Join("\n  ", found) +
               "\n\n" + AppName + " will not start. Remove them (Settings > System > About > Advanced system settings >\n" +
               "Environment Variables) unless you know which program added them and why.";
    }

    // Only the program's own files may be in its folder. Windows looks there first for many DLLs, and .NET
    // for configuration; an extra file or folder (a planted DLL, a ".local" redirection folder) stops the start.
    // source-manifest.txt: the project files' SHA-256 at install time (a text file, never loaded as code);
    // Uninstall.exe: removes the program, its Windows entries and its firewall rules (never loaded by the viewer).
    static readonly string[] FolderFiles = { "ReadSafeViewer.ico", "Uninstall.exe", "source-manifest.txt" };

    static string CheckFolder()
    {
        HashSet<string> allowed = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { Path.GetFileName(Application.ExecutablePath), ContentDll };
        allowed.UnionWith(MicrosoftFiles);
        allowed.UnionWith(FolderFiles);
        List<string> extra = new List<string>();
        foreach (string e in Directory.GetFileSystemEntries(appDir))
            if (!allowed.Contains(Path.GetFileName(e)) || Directory.Exists(e)) extra.Add(Path.GetFileName(e));
        if (extra.Count == 0) return null;
        return "The program's folder contains " + (extra.Count == 1 ? "something that is" : "things that are") + " not part of " + AppName + ":\n\n  " +
               string.Join("\n  ", extra.GetRange(0, Math.Min(extra.Count, 8))) + (extra.Count > 8 ? "\n  ..." : "") +
               "\n\nWindows or .NET could load code from there into the program, so " + AppName + " will not start.\n" +
               "Reinstall it (its Setup, or app\\Setup Scripts\\cmd\\Install.cmd), which removes them, or delete them from\n" + appDir;
    }

    // The checked files stay open until the program ends, shared for reading only: they cannot be changed,
    // replaced, renamed or deleted between the check and the moment they are loaded (the Content DLL only
    // when the page first asks for a file). The folder itself cannot be renamed either.
    static readonly List<IDisposable> locks = new List<IDisposable>();

    static void Lock(string path)
    {
        if (!File.Exists(path)) return;     // reported as missing by the signature check
        locks.Add(new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read));
    }

    static void LockFolder()
    {
        // FILE_LIST_DIRECTORY, shared for read and write but not delete (so no rename), FILE_FLAG_BACKUP_SEMANTICS
        SafeFileHandle h = CreateFileW(appDir.TrimEnd('\\'), 0x1, 0x1 | 0x2, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
        if (h.IsInvalid) throw new IOException("The program's folder could not be opened (error " + Marshal.GetLastWin32Error() + ").");
        locks.Add(h);
    }

    // The program and its Content DLL must be signed by the same certificate and unchanged since; the
    // WebView2 files must carry Microsoft's valid signature and be exactly the files the program was built
    // with (their SHA-256 is part of the signed program, so an older or other Microsoft file is refused too).
    // A .config file next to the program could send .NET to load copies from elsewhere, unchecked: refused.
    static string CheckSignatures()
    {
        string config = AppDomain.CurrentDomain.SetupInformation.ConfigurationFile;
        if (!string.IsNullOrEmpty(config) && File.Exists(config))
            return Path.GetFileName(Application.ExecutablePath) + ".config was found next to the program. It could make " + AppName +
                   " load files other than the ones it checks.\n\n" + AppName + " will not start. Delete that file or reinstall it (its Setup, or app\\Setup Scripts\\cmd\\Install.cmd).";
        if (AppDomain.CurrentDomain.DomainManager != null)
            return "Something has changed how .NET starts this program.\n\n" + AppName + " will not start. Reinstall it (its Setup, or app\\Setup Scripts\\cmd\\Install.cmd).";
        // Locked first, so the files checked below are the files that will be loaded.
        LockFolder();
        Lock(Application.ExecutablePath);
        Lock(Path.Combine(appDir, ContentDll));
        foreach (string f in MicrosoftFiles) Lock(Path.Combine(appDir, f));
        SignatureInfo self = Signature(Application.ExecutablePath);
        if (!self.Intact) return Tampered(Path.GetFileName(Application.ExecutablePath), self);
        SignatureInfo content = Signature(Path.Combine(appDir, ContentDll));
        if (!content.Intact) return Tampered(ContentDll, content);
        if (content.Thumbprint != self.Thumbprint)
            return ContentDll + " is signed by \"" + content.Signer + "\", not by the certificate of this program.\n\nReinstall " + AppName + ".";
        foreach (string f in MicrosoftFiles)
        {
            SignatureInfo ms = Signature(Path.Combine(appDir, f));
            if (!ms.Trusted || ms.Subject.IndexOf("O=Microsoft Corporation,", StringComparison.Ordinal) < 0) return Tampered(f, ms);
            if (!PinnedFiles.Matches(f, Sha256(Path.Combine(appDir, f))))
                return f + " cannot be trusted: it is signed by Microsoft but is not the version " + AppName +
                       " was built with.\n\n" + AppName + " will not start. Reinstall it (its Setup, or app\\Setup Scripts\\cmd\\Install.cmd).";
        }
        signature = self;
        return null;
    }

    static string Sha256(string path)
    {
        using (SHA256 sha = SHA256.Create())
        using (FileStream fs = File.OpenRead(path))
            return BitConverter.ToString(sha.ComputeHash(fs)).Replace("-", "");
    }

    static string Tampered(string file, SignatureInfo s)
    {
        string why = !File.Exists(Path.Combine(appDir, file)) ? "it is missing"
                   : s.Subject == null ? "it is not signed"
                   : s.Status == unchecked((int)0x80096010) ? "it has been changed since it was signed"
                   : "its signature is not valid (0x" + s.Status.ToString("X8") + ")";
        return file + " cannot be trusted: " + why + ".\n\n" + AppName + " will not start. Reinstall it (its Setup, or app\\Setup Scripts\\cmd\\Install.cmd).";
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    class WinTrustFileInfo
    {
        public uint cbStruct = (uint)Marshal.SizeOf(typeof(WinTrustFileInfo));
        public string pcwszFilePath;
        public IntPtr hFile = IntPtr.Zero, pgKnownSubject = IntPtr.Zero;
    }

    [StructLayout(LayoutKind.Sequential)]
    class WinTrustData
    {
        public uint cbStruct = (uint)Marshal.SizeOf(typeof(WinTrustData));
        public IntPtr pPolicyCallbackData = IntPtr.Zero, pSIPClientData = IntPtr.Zero;
        public uint dwUIChoice = 2;                 // WTD_UI_NONE
        public uint fdwRevocationChecks = 0;        // WTD_REVOKE_NONE
        public uint dwUnionChoice = 1;              // WTD_CHOICE_FILE
        public IntPtr pFile;
        public uint dwStateAction = 0;
        public IntPtr hWVTStateData = IntPtr.Zero, pwszURLReference = IntPtr.Zero;
        // Never goes online for the check: cached certificate data only, no revocation lookups.
        public uint dwProvFlags = 0x1000 /* WTD_CACHE_ONLY_URL_RETRIEVAL */ | 0x10 /* WTD_REVOCATION_CHECK_NONE */;
        public uint dwUIContext = 0;
        public IntPtr pSignatureSettings = IntPtr.Zero;
    }

    [DllImport("wintrust.dll", CharSet = CharSet.Unicode)]
    static extern int WinVerifyTrust(IntPtr hwnd, [MarshalAs(UnmanagedType.LPStruct)] Guid action, WinTrustData data);

    static readonly Guid VerifyV2 = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");   // WINTRUST_ACTION_GENERIC_VERIFY_V2

    static SignatureInfo Signature(string path)
    {
        SignatureInfo s = new SignatureInfo();
        if (!File.Exists(path)) return s;
        WinTrustFileInfo file = new WinTrustFileInfo { pcwszFilePath = path };
        WinTrustData data = new WinTrustData();
        data.pFile = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(WinTrustFileInfo)));
        try
        {
            Marshal.StructureToPtr(file, data.pFile, false);
            s.Status = WinVerifyTrust(IntPtr.Zero, VerifyV2, data);
        }
        finally
        {
            Marshal.DestroyStructure(data.pFile, typeof(WinTrustFileInfo));
            Marshal.FreeCoTaskMem(data.pFile);
        }
        try
        {
            X509Certificate2 cert = new X509Certificate2(X509Certificate.CreateFromSignedFile(path));
            s.Subject = cert.Subject;
            s.Thumbprint = cert.Thumbprint;
        }
        catch { }
        return s;
    }

    // ------------------------------------------------------------------ unexpected errors

    // An unexpected error is logged and the window keeps running, instead of a crash: a crash would hand
    // Windows Error Reporting a memory dump of the process, which can hold the open document. The log
    // (%LOCALAPPDATA%\ReadSafeViewer\errors.log) gets the error's type and stack only - never its
    // message, which can quote document text or file paths.
    static void CatchUnexpectedErrors()
    {
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.ThreadException += (s, e) => LogError(e.Exception);
        TaskScheduler.UnobservedTaskException += (s, e) => { LogError(e.Exception); e.SetObserved(); };
        // An error on another thread cannot be survived: log it and end without a crash dump.
        AppDomain.CurrentDomain.UnhandledException += (s, e) => { LogError(e.ExceptionObject as Exception); Environment.Exit(3); };
    }

    static void LogError(Exception ex)
    {
        try
        {
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), DataFolder);
            Directory.CreateDirectory(dir);
            string log = Path.Combine(dir, "errors.log");
            if (File.Exists(log) && new FileInfo(log).Length > 256 * 1024) File.Delete(log);
            StringBuilder sb = new StringBuilder();
            sb.Append(DateTime.Now.ToString("s")).Append("  ").Append(AppName).Append(' ').Append(AppVersion).Append("\r\n");
            for (Exception e = ex; e != null; e = e.InnerException)
                sb.Append(e.GetType().FullName).Append("\r\n").Append(e.StackTrace).Append("\r\n");
            File.AppendAllText(log, sb.Append("\r\n").ToString());
        }
        catch { }
    }

    // ------------------------------------------------------------------ Windows registrations

    // The entries the installer made (Open for .md files, "Open with", pictures/video/audio). An entry that
    // points to a deleted copy is a risk: any program running as you could put its own program there, and
    // opening a .md file would start it. An installed copy corrects such entries at start; the Program Files
    // copy also corrects entries pointing to any other copy. Development builds and copies run from other
    // folders never touch them, and entries that are not there (e.g. after uninstalling) are not added.
    static readonly string[] RegistrationKeys =
    {
        @"Software\Classes\" + DataFolder + ".md",
        @"Software\Classes\" + DataFolder + ".media",
        @"Software\Classes\Applications\" + DataFolder + ".exe"
    };

    static void RepairRegistrations(string self)
    {
        string dir = Path.GetDirectoryName(self);
        string programFiles = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), DataFolder);
        string perUser = Path.Combine(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs"), DataFolder);
        bool inProgramFiles = SamePath(dir, programFiles);
        if (!inProgramFiles && !SamePath(dir, perUser)) return;
        foreach (string key in RegistrationKeys)
            using (RegistryKey command = Registry.CurrentUser.OpenSubKey(key + @"\shell\open\command", true))
            {
                if (command == null) continue;
                if (!NeedsRepair(CommandExe(command.GetValue("") as string), self, inProgramFiles, File.Exists)) continue;
                command.SetValue("", "\"" + self + "\" \"%1\"");
                using (RegistryKey icon = Registry.CurrentUser.CreateSubKey(key + @"\DefaultIcon"))
                    icon.SetValue("", "\"" + self + "\",0");
            }
    }

    // Whether an entry that starts `registered` must be pointed at this copy (`self`) instead.
    static bool NeedsRepair(string registered, string self, bool selfInProgramFiles, Func<string, bool> exists)
    {
        if (string.IsNullOrEmpty(registered)) return true;                     // no program in the entry
        if (SamePath(registered, self)) return false;                          // already this copy
        if (!exists(registered)) return true;                                  // a deleted copy
        return selfInProgramFiles;                                             // the Program Files copy wins
    }

    // The program an Open command starts: "C:\path\app.exe" "%1"  ->  C:\path\app.exe
    static string CommandExe(string command)
    {
        if (string.IsNullOrEmpty(command)) return null;
        Match m = Regex.Match(command, @"^\s*(?:""([^""]+)""|(\S+))");
        return m.Success ? (m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value) : null;
    }

    static bool SamePath(string a, string b)
    {
        try { return string.Equals(Path.GetFullPath(a).TrimEnd('\\'), Path.GetFullPath(b).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase); }
        catch { return false; }
    }

    // ------------------------------------------------------------------ page files (signed Content DLL)

    static Assembly content;
    static readonly object contentLock = new object();

    // A page file or bundled library by its path ("viewer.html", "lib/katex/katex.min.js"); null if absent.
    static byte[] ContentFile(string name)
    {
        lock (contentLock)
        {
            if (content == null) content = Assembly.LoadFrom(Path.Combine(appDir, ContentDll));
            using (Stream s = content.GetManifestResourceStream(name))
            {
                if (s == null) return null;
                MemoryStream m = new MemoryStream();
                s.CopyTo(m);
                return m.ToArray();
            }
        }
    }

    // ------------------------------------------------------------------ status for the page

    // Firewall (read-only). Nothing listens on the network, so no rules are needed. The block rules Setup adds
    // (and Uninstall.exe removes) make Windows refuse any traffic in or out of this program as well.
    const string FirewallGroup = "ReadSafe Viewer";
    const string FirewallDetail = "The viewer exposes no network port. When verified, its full-scope block rules make Windows refuse traffic in or out of ReadSafeViewer.exe itself. Status checks Windows Firewall on all profiles and whether local policy changes are allowed; Group Policy can still affect effective firewall policy. The rules do not cover the WebView2 engine (msedgewebview2.exe), which Windows shares with other apps.";

    class FirewallStatus
    {
        public bool Readable, FirewallOn, LocalRulesAllowed, BlockIn, BlockOut, HasRules;
        public List<string> Rules = new List<string>();
        public bool Blocked { get { return Readable && FirewallOn && LocalRulesAllowed && BlockIn && BlockOut; } }
        public string Label
        {
            get
            {
                if (!Readable) return "status unknown";
                if (!FirewallOn) return "Windows Firewall off";
                if (Blocked) return "full-scope rules verified";
                if (HasRules && !LocalRulesAllowed) return "local firewall rules overridden";
                return HasRules ? "rules incomplete" : "no network port";
            }
        }
        public string Summary
        {
            get
            {
                if (!Readable) return "Windows Firewall status or rules could not be read";
                if (!FirewallOn) return "Windows Firewall is off for at least one profile";
                if (Blocked) return "Full-scope local block rules verified for ReadSafeViewer.exe; effective Windows policy may differ - and no network port";
                if (HasRules && !LocalRulesAllowed) return "Windows policy may prevent local firewall rules from taking effect";
                if (BlockIn || BlockOut) return "Partly blocked (" + (BlockIn ? "incoming" : "outgoing") + " only) - no network port";
                if (HasRules) return "Viewer firewall rules exist but do not prove a full block";
                return "Not needed - no network port (block rules not added)";
            }
        }
    }

    static bool FirewallAnyValue(object value, bool allowEmpty)
    {
        string text = Convert.ToString(value);
        return (allowEmpty && string.IsNullOrWhiteSpace(text)) || text == "*" || string.Equals(text, "Any", StringComparison.OrdinalIgnoreCase);
    }

    static bool IsFullViewerBlockRule(dynamic rule, string expectedName, string self, int direction)
    {
        try
        {
            return string.Equals(rule.Name as string, expectedName, StringComparison.OrdinalIgnoreCase) &&
                   string.Equals(Path.GetFullPath(Environment.ExpandEnvironmentVariables(rule.ApplicationName as string)), self, StringComparison.OrdinalIgnoreCase) &&
                   Convert.ToInt32(rule.Direction) == direction && Convert.ToInt32(rule.Action) == 0 &&
                   Convert.ToBoolean(rule.Enabled) && Convert.ToInt32(rule.Profiles) == 0x7FFFFFFF &&
                   Convert.ToInt32(rule.Protocol) == 256 &&
                   FirewallAnyValue(rule.LocalAddresses, false) && FirewallAnyValue(rule.RemoteAddresses, false) &&
                   FirewallAnyValue(rule.LocalPorts, true) && FirewallAnyValue(rule.RemotePorts, true) &&
                   string.Equals(Convert.ToString(rule.InterfaceTypes), "All", StringComparison.OrdinalIgnoreCase);
        }
        catch { return false; }
    }

    static FirewallStatus GetFirewallStatus()
    {
        FirewallStatus st = new FirewallStatus();
        object fwPolicy = null;
        try
        {
            fwPolicy = Activator.CreateInstance(Type.GetTypeFromProgID("HNetCfg.FwPolicy2"));
            dynamic policy = fwPolicy;
            int activeProfiles = Convert.ToInt32(policy.CurrentProfileTypes);
            if (activeProfiles == 0) throw new InvalidOperationException("No active firewall profile could be read.");
            // NET_FW_MODIFY_STATE_OK (0) means local rule changes can take effect.
            st.LocalRulesAllowed = Convert.ToInt32(policy.LocalPolicyModifyState) == 0;
            st.FirewallOn = true;
            foreach (int bit in new[] { 1, 2, 4 })
                if (!Convert.ToBoolean(policy.FirewallEnabled[bit])) st.FirewallOn = false;
            string self = Path.GetFullPath(Application.ExecutablePath);
            foreach (object item in (System.Collections.IEnumerable)policy.Rules)
            {
                try
                {
                    dynamic rule = item;
                    string group = rule.Grouping as string;
                    if (group != FirewallGroup) continue;
                    string name = rule.Name as string;
                    if (name != FirewallGroup + " - block incoming" && name != FirewallGroup + " - block outgoing") continue;
                    st.HasRules = true;
                    if (!string.IsNullOrEmpty(name)) st.Rules.Add(name);
                    if (IsFullViewerBlockRule(rule, FirewallGroup + " - block incoming", self, 1)) st.BlockIn = true;
                    if (IsFullViewerBlockRule(rule, FirewallGroup + " - block outgoing", self, 2)) st.BlockOut = true;
                }
                finally { if (System.Runtime.InteropServices.Marshal.IsComObject(item)) System.Runtime.InteropServices.Marshal.ReleaseComObject(item); }
            }
            st.Readable = true;
        }
        catch { st.Readable = false; }
        finally { if (fwPolicy != null && System.Runtime.InteropServices.Marshal.IsComObject(fwPolicy)) System.Runtime.InteropServices.Marshal.ReleaseComObject(fwPolicy); }
        return st;
    }

    static string FirewallJson()
    {
        FirewallStatus st = GetFirewallStatus();
        StringBuilder rules = new StringBuilder();
        foreach (string r in st.Rules) { if (rules.Length > 0) rules.Append(','); rules.Append(Json(r)); }
        string state = !st.Readable ? "unknown" : !st.FirewallOn ? "disabled" : st.Blocked ? "blocked" : st.HasRules ? "partial" : "nonetwork";
        return "{\"readable\":" + (st.Readable ? "true" : "false") + ",\"firewallOn\":" + (st.FirewallOn ? "true" : "false") + ",\"localRulesAllowed\":" + (st.LocalRulesAllowed ? "true" : "false") +
               ",\"state\":" + Json(state) +
               ",\"label\":" + Json(st.Label) + ",\"summary\":" + Json(st.Summary) +
               ",\"detail\":" + Json(FirewallDetail) + ",\"rules\":[" + rules + "]}";
    }


    // ------------------------------------------------------------------ about

    class Library { public string Name, Use, Version, File; }

    // Library versions come from the list in viewer.js (LIBRARIES) inside the Content DLL, so both About
    // windows show the same thing; build.ps1 checks that each bundled file really is that version.
    static List<Library> Libraries()
    {
        string js = "";
        try { js = Encoding.UTF8.GetString(ContentFile("viewer.js")); } catch { }
        Dictionary<string, string> versions = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (Match m in Regex.Matches(js, @"name: '([^']+)', version: '([^']+)'"))
            versions[m.Groups[1].Value] = m.Groups[2].Value;

        List<Library> libs = new List<Library>();
        string[,] known =
        {
            { "marked", "Markdown to HTML", "marked.min.js" },
            { "KaTeX", "Math equations", @"lib\katex" },
            { "highlight.js", "Code colouring", @"lib\highlight" },
            { "Mermaid", "Diagrams", @"lib\mermaid" }
        };
        for (int i = 0; i < known.GetLength(0); i++)
        {
            string v;
            if (!versions.TryGetValue(known[i, 0], out v)) v = "?";
            libs.Add(new Library { Name = known[i, 0], Use = known[i, 1], Version = v, File = known[i, 2] });
        }
        return libs;
    }

    static string AboutText()
    {
        StringBuilder sb = new StringBuilder();
        sb.AppendLine(AppName + " " + AppVersion);
        sb.AppendLine("Created by Shaimaa Soltan - MIT License");
        sb.AppendLine("Contact: shaimaasultan@hotmail.com - https://github.com/shaimaasultan");
        sb.AppendLine();
        sb.AppendLine("PREVIEW ONLY: Markdown files are displayed, never executed. Scripts, event handlers,");
        sb.AppendLine("javascript: links, frames, forms and plugins in a document are removed before display");
        sb.AppendLine("and also blocked by the window's security policy. Supported text and media types are read;");
        sb.AppendLine("HTML is text by default, with an optional script-free sandboxed preview. PDFs and emails are");
        sb.AppendLine("shown without running or opening anything inside them. Programs and archives are refused.");
        sb.AppendLine();
        sb.AppendLine("NO NETWORK PORT: the page is shown at a private address inside this window and every");
        sb.AppendLine("request is answered by the program itself. Developer tools are off, and the app will not");
        sb.AppendLine("show documents if WebView2 debugging has been switched on.");
        sb.AppendLine();
        sb.AppendLine("NO DOCUMENT NETWORK ACCESS: the WebView2 engine cannot look up internet addresses, and the window");
        sb.AppendLine("loads no linked web pictures or media, and the program itself never goes online.");
        sb.AppendLine("UPDATES: the WebView2 Runtime (the browser engine) is kept up to date by Windows; the three");
        sb.AppendLine("WebView2 SDK files next to this program are pinned and change only with a new signed build.");
        sb.AppendLine("Web and mail links open outside this window only after you have seen the real address.");
        sb.AppendLine();
        sb.AppendLine("PRIVATE: the window runs InPrivate - no history of the documents you view is kept. No camera,");
        sb.AppendLine("microphone, location, notification or clipboard-reading access; downloads only from the viewer.");
        sb.AppendLine("Each window holds a resolved directory boundary open; file handles are checked against it,");
        sb.AppendLine("so junctions and symbolic links cannot redirect reads outside that boundary.");
        sb.AppendLine();
        if (signature != null)
        {
            sb.AppendLine("SIGNED: the program and " + ContentDll + " (the page and every");
            sb.AppendLine("library - there are no loose script files) are signed by \"" + signature.Signer + "\"");
            sb.AppendLine("and checked at every start; the WebView2 files must carry Microsoft's signature and be");
            sb.AppendLine("the exact versions it was built with. A changed, swapped or missing file, or anything");
            sb.AppendLine("extra in the program's folder, stops the app. The checked files stay locked while it");
            sb.AppendLine("runs, Windows loads system DLLs only from System32, and the WebView2 engine must be");
            sb.AppendLine("Microsoft's, from Program Files.");
            sb.AppendLine("     certificate " + signature.Thumbprint);
            sb.AppendLine("     " + (signature.Trusted ? "trusted by Windows"
                          : "made on this PC, not in Windows' trusted list (Trust-Certificate.cmd adds it)"));
            sb.AppendLine();
        }
        sb.AppendLine("LIBRARIES (all bundled - document rendering needs no internet):");
        foreach (Library lib in Libraries())
        {
            sb.AppendLine();
            sb.AppendLine("- " + lib.Name + " " + lib.Version + "  (" + lib.Use + ")");
            sb.AppendLine("     " + lib.File + " (inside the signed " + ContentDll + ")");
        }
        sb.AppendLine();
        sb.AppendLine("BUILT WITH:");
        sb.AppendLine("- Windows app: C# 5, compiled with csc.exe from .NET Framework 4 (included with Windows);");
        sb.AppendLine("     running on .NET Framework CLR " + Environment.Version);
        string wvRuntime, wvSdk;
        WebView2Versions(out wvRuntime, out wvSdk);
        sb.AppendLine("- Window: own window with the WebView2 control - WebView2 Runtime " + (wvRuntime ?? "(not found)") +
                      ", WebView2 SDK " + (wvSdk ?? "?") + " (Microsoft.Web.WebView2)");
        sb.AppendLine("- Installer: PowerShell scripts (build, install, uninstall); installed in Program Files (one administrator prompt, for the copy only), file association for your account");
        sb.AppendLine("- Viewer: HTML, CSS and JavaScript, no frameworks");
        sb.AppendLine("- Created by: Shaimaa Said Soltan (shaimaasultan@hotmail.com, https://github.com/shaimaasultan)");
        sb.AppendLine("- License: MIT (see LICENSE); bundled libraries keep their own licenses");
        sb.AppendLine("- Made using: GPT-5 (original viewer); extended and tested with Claude Code (Anthropic)");
        sb.AppendLine();
        FirewallStatus fw = GetFirewallStatus();
        sb.AppendLine("FIREWALL: " + fw.Summary + (fw.Readable ? (fw.FirewallOn ? " (Windows Firewall is on)" : " (Windows Firewall is OFF)") : " (status could not be read)"));
        foreach (string r in fw.Rules) sb.AppendLine("     rule: " + r);
        sb.AppendLine("     " + FirewallDetail);
        sb.AppendLine();
        sb.Append("Installed in: " + appDir.TrimEnd('\\'));
        return sb.ToString();
    }

    // Installed WebView2 Runtime (updates with Windows/Edge) and the SDK this program was built with.
    // The checked msedgewebview2.exe this run's engine started from (set by CheckEngine).
    static string enginePath;

    // GET <token>/webview2, for the header's WebView2 tag: what this PC can tell about the engine and the SDK, read
    // locally - nothing goes online. The Runtime's version folder is created when Windows installs that version; the
    // program's link time is when the SDK was built in; update-check.txt is the last Check-Updates.cmd result, on
    // the PC that builds the app.
    static string WebView2Json()
    {
        string runtime, sdk;
        WebView2Versions(out runtime, out sdk);
        string installed = null;
        try { if (enginePath != null) installed = Directory.GetCreationTimeUtc(Path.GetDirectoryName(enginePath)).ToString("o"); } catch { }
        string built = null;
        try
        {
            // A deterministic build stores a hash there instead of a time: only a plausible time is shown.
            DateTime link = LinkTimeUtc(Application.ExecutablePath);
            if (link.Year >= 2020 && link <= DateTime.UtcNow.AddDays(1)) built = link.ToString("o");
        }
        catch { }
        // How the record was read is reported too ("missing", "read: N lines", "too large: N bytes", "error: <type>"),
        // so the dialog shows why a newer SDK is or is not named.
        string checkedAt = null, sdkLatest = null, record = null, recordPath = null;
        try
        {
            recordPath = Path.Combine(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), DataFolder), "update-check.txt");
            if (!File.Exists(recordPath)) record = "missing";
            else
            {
                long size = new FileInfo(recordPath).Length;
                if (size > 65536) record = "too large: " + size + " bytes";
                else
                {
                    string[] lines = File.ReadAllLines(recordPath);
                    foreach (string line in lines)
                    {
                        Match m = Regex.Match(line, @"^checked=(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)$");
                        if (m.Success) checkedAt = m.Groups[1].Value;
                        m = Regex.Match(line, @"^sdk=(\d{1,6}(?:\.\d{1,9}){1,3})$");
                        if (m.Success) sdkLatest = m.Groups[1].Value;
                    }
                    record = "read: " + lines.Length + " lines";
                }
            }
        }
        catch (Exception e) { record = "error: " + e.GetType().Name; }
        return "{\"runtime\":" + Json(runtime) + ",\"runtimeInstalled\":" + Json(installed) + ",\"sdk\":" + Json(sdk) +
               ",\"app\":" + Json(AppVersion) + ",\"built\":" + Json(built) +
               ",\"devChecked\":" + Json(checkedAt) + ",\"devSdkLatest\":" + Json(sdkLatest) +
               ",\"devRecord\":" + Json(record) + ",\"devRecordPath\":" + Json(recordPath) + "}";
    }

    // The time the C# compiler wrote into the program's PE header (seconds since 1970, UTC).
    static DateTime LinkTimeUtc(string exe)
    {
        byte[] head = new byte[4096];
        using (FileStream f = new FileStream(exe, FileMode.Open, FileAccess.Read, FileShare.Read))
            if (f.Read(head, 0, head.Length) < 512) throw new InvalidDataException();
        int pe = BitConverter.ToInt32(head, 0x3C);
        if (pe < 0 || pe + 12 > head.Length || head[pe] != 'P' || head[pe + 1] != 'E' || head[pe + 2] != 0 || head[pe + 3] != 0)
            throw new InvalidDataException();
        return new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddSeconds(BitConverter.ToUInt32(head, pe + 8));
    }

    static void WebView2Versions(out string runtime, out string sdk)
    {
        runtime = null; sdk = null;
        try { runtime = CoreWebView2Environment.GetAvailableBrowserVersionString(); } catch { }
        try { sdk = FileVersionInfo.GetVersionInfo(typeof(CoreWebView2Environment).Assembly.Location).FileVersion; } catch { }
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();

    // Native About window: a green firewall marker ("no network port", or "blocked in & out" with the
    // optional block rules) above the full About text.
    static void ShowAboutWindow()
    {
        System.Drawing.Font ui = new System.Drawing.Font("Segoe UI", 9.5f);
        Form form = new Form();
        form.SuspendLayout();
        // Layout below is in 96-DPI units; Windows Forms scales it to the screen's DPI.
        form.AutoScaleDimensions = new System.Drawing.SizeF(96F, 96F);
        form.AutoScaleMode = AutoScaleMode.Dpi;
        form.Text = "About " + AppName;
        form.FormBorderStyle = FormBorderStyle.FixedDialog;
        form.MaximizeBox = false;
        form.MinimizeBox = false;
        form.StartPosition = FormStartPosition.CenterScreen;
        form.ClientSize = new System.Drawing.Size(780, 600);
        form.Font = ui;
        try { form.Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

        Label title = new Label();
        title.Text = AppName + " " + AppVersion;
        title.Font = new System.Drawing.Font("Segoe UI Semibold", 13f);
        title.AutoSize = true;
        title.Location = new System.Drawing.Point(16, 12);

        // The marker: a coloured bar with a dot, like the badge in the viewer window.
        FirewallStatus fw = GetFirewallStatus();
        Label marker = new Label();
        marker.AutoSize = false;
        marker.Location = new System.Drawing.Point(16, 50);
        marker.Size = new System.Drawing.Size(748, 46);
        marker.Padding = new Padding(10, 0, 10, 0);
        marker.TextAlign = System.Drawing.ContentAlignment.MiddleLeft;
        marker.Font = new System.Drawing.Font("Segoe UI Semibold", 10.5f);
        bool fwOkay = fw.Readable && fw.FirewallOn && (!fw.HasRules || fw.Blocked);
        marker.ForeColor = fwOkay ? System.Drawing.Color.FromArgb(0x1A, 0x7F, 0x37) : System.Drawing.Color.FromArgb(0xCF, 0x22, 0x2E);
        marker.BackColor = fwOkay ? System.Drawing.Color.FromArgb(0xDA, 0xFB, 0xE1) : System.Drawing.Color.FromArgb(0xFF, 0xEB, 0xE9);
        marker.BorderStyle = BorderStyle.FixedSingle;
        marker.UseMnemonic = false;                     // show "&" as text (not a keyboard-shortcut marker)
        marker.Text = "\u25CF  Firewall: " + fw.Label + "   \u2014   " + fw.Summary +
                      (fw.Readable ? (fw.FirewallOn ? " \u00B7 Windows Firewall on" : " \u00B7 Windows Firewall OFF") : " \u00B7 status unknown");
        ToolTip tip = new ToolTip();
        tip.SetToolTip(marker, FirewallDetail);
        marker.AccessibleName = "Firewall: " + fw.Label;

        TextBox text = new TextBox();
        text.Multiline = true;
        text.ReadOnly = true;
        text.ScrollBars = ScrollBars.Both;
        text.WordWrap = false;
        text.BackColor = System.Drawing.SystemColors.Window;
        text.Font = new System.Drawing.Font("Consolas", 9.5f);
        text.Location = new System.Drawing.Point(16, 108);
        text.Size = new System.Drawing.Size(748, 436);
        text.Text = AboutText().Replace("\r\n", "\n").Replace("\n", "\r\n");

        Button okButton = new Button();
        okButton.Text = "OK";
        okButton.DialogResult = DialogResult.OK;
        okButton.Size = new System.Drawing.Size(96, 32);
        okButton.Location = new System.Drawing.Point(668, 556);
        form.AcceptButton = okButton;
        form.CancelButton = okButton;

        form.Controls.AddRange(new Control[] { title, marker, text, okButton });
        form.ResumeLayout(true);
        form.Shown += (s, e) => { okButton.Focus(); text.SelectionLength = 0; };
        form.ShowDialog();
    }

    // ------------------------------------------------------------------ viewer window
    // Every request the page makes to the private address is intercepted (WebResourceRequested) and
    // answered by HandleStream through an in-memory stream.

    class ViewerForm : Form
    {
        static CoreWebView2Environment env;
        readonly WebView2 web = new WebView2();
        readonly string startUrl;
        readonly DocScope scope;      // what this window may read (see DocScope)
        readonly ViewerApp app;

        public ViewerForm(string url, DocScope scope, ViewerApp app)
        {
            startUrl = url;
            this.scope = scope;
            this.app = app;
            if (!scope.Acquire()) throw new ObjectDisposedException("DocScope");
            scopeAcquired = true;
            SuspendLayout();
            AutoScaleDimensions = new System.Drawing.SizeF(96F, 96F);
            AutoScaleMode = AutoScaleMode.Dpi;
            Text = AppName;
            ClientSize = new System.Drawing.Size(1200, 860);
            // A file opened from Explorer should appear on the monitor where it was opened.
            System.Drawing.Rectangle openingArea = Screen.FromPoint(Cursor.Position).WorkingArea;
            StartPosition = FormStartPosition.Manual;
            Location = openingArea.Location;
            try { Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
            web.Dock = DockStyle.Fill;
            Controls.Add(web);
            ResumeLayout(true);
            Shown += (s, e) => FitToWorkingArea();
            Load += async (s, e) => await StartAsync();
        }

        bool scopeAcquired;

        protected override void Dispose(bool disposing)
        {
            try { base.Dispose(disposing); }
            finally
            {
                if (disposing && scopeAcquired)
                {
                    scopeAcquired = false;
                    scope.Release();
                }
            }
        }

        // Keep the initial window inside the usable area of the screen it opened on. ClientSize is
        // intentionally allowed to shrink below its usual 1200 x 860 on smaller displays.
        void FitToWorkingArea()
        {
            System.Drawing.Rectangle area = Screen.FromHandle(Handle).WorkingArea;
            int width = Math.Min(Width, area.Width);
            int height = Math.Min(Height, area.Height);
            Bounds = new System.Drawing.Rectangle(area.Left + (area.Width - width) / 2,
                                                  area.Top + (area.Height - height) / 2,
                                                  width, height);
        }

        async Task StartAsync()
        {
            try
            {
                if (env == null)
                {
                    // Browser data starts empty at every start, in a new folder of its own: nothing left there
                    // earlier (by this app or another program) is read by the engine.
                    string data = FreshDataFolder();
                    // Developer access stays off: WebView2 would otherwise accept extra browser switches
                    // (e.g. --remote-debugging-port) or another browser/data folder from WEBVIEW2_* variables.
                    foreach (string name in new System.Collections.ArrayList(Environment.GetEnvironmentVariables().Keys))
                        if (name.StartsWith("WEBVIEW2_", StringComparison.OrdinalIgnoreCase))
                            Environment.SetEnvironmentVariable(name, null);
                    CoreWebView2EnvironmentOptions options = new CoreWebView2EnvironmentOptions();
                    // No background traffic from the engine itself: no component updates, field trials,
                    // reliability reports, hyperlink pings or other background requests.
                    // msOneAuthWAM off: the engine otherwise signs in to the Windows/Microsoft account through
                    // Windows' account manager at start-up and contacts Microsoft 365 servers.
                    // host-resolver-rules: the engine cannot look up any internet name, so it cannot connect
                    // anywhere (the page's own address is answered in-process and never looked up).
                    options.AdditionalBrowserArguments = "--disable-background-networking --disable-component-update" +
                                                         " --disable-domain-reliability --no-pings" +
                                                         " --disable-features=msOneAuthWAM" +
                                                         " \"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE mdviewer.example\"";
                    options.IsCustomCrashReportingEnabled = true;           // crash reports stay on this PC
                    options.AllowSingleSignOnUsingOSPrimaryAccount = false; // never signs in with the Windows account
                    env = await CoreWebView2Environment.CreateAsync(null, data, options);
                }
                // InPrivate: nothing about the documents viewed (history, cache, page data) is written to disk.
                CoreWebView2ControllerOptions controller = env.CreateCoreWebView2ControllerOptions();
                controller.IsInPrivateModeEnabled = true;
                await web.EnsureCoreWebView2Async(env, controller);
            }
            catch (Exception ex)
            {
                MessageBox.Show("The Microsoft Edge WebView2 Runtime could not be started:\n" + ex.Message +
                                "\n\nIt is part of Windows 11; it can also be installed from developer.microsoft.com/microsoft-edge/webview2.",
                                AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                Close();
                return;
            }

            CoreWebView2 core = web.CoreWebView2;
            // Last check: if debugging was switched on some other way (e.g. an administrator policy),
            // do not show any document in this window.
            if (DebuggingSwitchedOn((int)core.BrowserProcessId))
            {
                MessageBox.Show("Developer debugging is switched on for WebView2 on this computer (or the app could not check it), so " + AppName +
                                " will not open documents.\n\nRemove the WebView2 debugging setting (WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS or an\n" +
                                "AdditionalBrowserArguments policy) and start it again.", AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                Close();
                return;
            }
            // The engine that was started must be Microsoft's WebView2 Runtime from a folder only an
            // administrator can change, not another browser picked by a setting.
            string engineProblem = CheckEngine((int)core.BrowserProcessId);
            if (engineProblem != null)
            {
                MessageBox.Show(engineProblem + "\n\n" + AppName + " will not open documents. Repair or reinstall the Microsoft Edge WebView2 Runtime\n" +
                                "(Settings > Apps) and remove any setting that points WebView2 to another browser folder.",
                                AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                Close();
                return;
            }
            core.Settings.AreDevToolsEnabled = false;          // no F12 / Inspect
            core.Settings.AreHostObjectsAllowed = false;       // the page gets no access to .NET objects
            core.Settings.IsWebMessageEnabled = false;         // ...and no message channel to the program
            core.Settings.IsStatusBarEnabled = false;
            // SmartScreen would send addresses to Microsoft for checking. This window only ever shows the
            // private address; web links open in the default browser, which does its own checking.
            core.Settings.IsReputationCheckingRequired = false;
            core.Settings.IsGeneralAutofillEnabled = false;
            core.Settings.IsPasswordAutosaveEnabled = false;

            // No camera, microphone, location, notifications, clipboard reading etc. Writing to a file the user
            // picked in the Save As dialog (Export / Save) is left to WebView2's own question.
            core.PermissionRequested += (s, e) =>
            {
                e.State = e.PermissionKind == CoreWebView2PermissionKind.FileReadWrite && IsPrivate(e.Uri)
                    ? CoreWebView2PermissionState.Default : CoreWebView2PermissionState.Deny;
            };
            // Downloads only from the viewer itself (Export / Save, "Save image as" on a picture it shows).
            core.DownloadStarting += (s, e) =>
            {
                string uri = e.DownloadOperation.Uri;
                if (!IsPrivate(uri) && !uri.StartsWith("blob:" + PrivateHost + "/", StringComparison.OrdinalIgnoreCase)) e.Cancel = true;
            };
            // Right-click menu: copying, saving pictures, opening links and printing only (no Share, web
            // capture, QR codes or other browser extras).
            core.ContextMenuRequested += (s, e) => TrimMenu(e.MenuItems);

            core.AddWebResourceRequestedFilter(PrivateHost + "/*", CoreWebView2WebResourceContext.All);
            core.WebResourceRequested += OnRequest;

            // The window only ever shows the private address. Web links open in the default browser;
            // anything else (file:, other schemes) is simply blocked.
            core.NavigationStarting += (s, e) =>
            {
                if (!IsPrivate(e.Uri)) { e.Cancel = true; AskOpenOutside(e.Uri); }
            };
            core.NewWindowRequested += (s, e) =>
            {
                e.Handled = true;
                if (IsPrivate(e.Uri)) app.Show(new ViewerForm(e.Uri, scope, app));   // e.g. a linked image: same folder scope
                else AskOpenOutside(e.Uri);
            };
            // Frames never go anywhere: the only one, the HTML preview, is written in by the page (about:srcdoc).
            // NavigationStarting above covers the window itself, not its frames.
            core.FrameNavigationStarting += (s, e) =>
            {
                if (e.Uri != "about:srcdoc" && e.Uri != "about:blank") e.Cancel = true;
            };
            // Other programs are never started through a link's scheme (ms-settings:, search-ms:, …); web and mail
            // links go through AskOpenOutside only.
            core.LaunchingExternalUriScheme += (s, e) => { e.Cancel = true; };
            // No screen, window or tab capture.
            core.ScreenCaptureStarting += (s, e) => { e.Cancel = true; };
            core.DocumentTitleChanged += (s, e) => { Text = core.DocumentTitle; };
            core.Navigate(startUrl);
        }

        // If the engine's command line cannot be read, debugging counts as switched on.
        static bool DebuggingSwitchedOn(int browserPid)
        {
            bool found = false;
            try
            {
                using (System.Management.ManagementObjectSearcher q = new System.Management.ManagementObjectSearcher(
                    "SELECT CommandLine FROM Win32_Process WHERE ProcessId = " + browserPid))
                    foreach (System.Management.ManagementObject o in q.Get())
                    {
                        string cmd = o["CommandLine"] as string;
                        if (cmd == null) return true;
                        found = true;
                        if (cmd.IndexOf("--remote-debugging", StringComparison.OrdinalIgnoreCase) >= 0 ||
                            cmd.IndexOf("--auto-open-devtools", StringComparison.OrdinalIgnoreCase) >= 0) return true;
                    }
            }
            catch { return true; }
            return !found;
        }

        // null if the engine process is msedgewebview2.exe under Program Files with Microsoft's valid signature.
        static string CheckEngine(int browserPid)
        {
            string path = ProcessPath(browserPid);
            if (path == null) return "The WebView2 engine could not be checked.";
            string real = RealPath(path) ?? path;
            bool inProgramFiles = false;
            foreach (Environment.SpecialFolder f in new[] { Environment.SpecialFolder.ProgramFilesX86, Environment.SpecialFolder.ProgramFiles })
            {
                string root = Environment.GetFolderPath(f);
                if (root.Length > 0 && real.StartsWith(root.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)) inProgramFiles = true;
            }
            if (!inProgramFiles || !Path.GetFileName(real).Equals("msedgewebview2.exe", StringComparison.OrdinalIgnoreCase))
                return "The WebView2 engine was started from an unexpected place:\n" + real;
            SignatureInfo s = Signature(real);
            if (!s.Trusted || s.Subject.IndexOf("O=Microsoft Corporation,", StringComparison.Ordinal) < 0)
                return "The WebView2 engine is not signed by Microsoft:\n" + real;
            enginePath = real;
            return null;
        }

        internal static string ProcessPath(int pid)
        {
            IntPtr h = OpenProcess(0x1000, false, pid);       // PROCESS_QUERY_LIMITED_INFORMATION
            if (h == IntPtr.Zero) return null;
            try
            {
                StringBuilder sb = new StringBuilder(1024);
                int size = sb.Capacity;
                return QueryFullProcessImageNameW(h, 0, sb, ref size) ? sb.ToString(0, size) : null;
            }
            finally { CloseHandle(h); }
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder name, ref int size);

        // %LOCALAPPDATA%\ReadSafeViewer\WebView2\<random>: a new, empty folder for this run. Each run
        // keeps a lock file open in its folder; folders without a held lock (ended runs, and the single shared
        // folder of earlier versions with its caches and history) are deleted. The last run's folder goes at
        // the next start, as the engine may still be closing when this program ends.
        static FileStream dataLock;

        static string FreshDataFolder()
        {
            string root = Path.Combine(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), DataFolder), "WebView2");
            Directory.CreateDirectory(root);
            foreach (string dir in Directory.GetDirectories(root))
            {
                string lockFile = Path.Combine(dir, ".inuse");
                try
                {
                    if (File.Exists(lockFile)) new FileStream(lockFile, FileMode.Open, FileAccess.ReadWrite, FileShare.None).Dispose();
                    Directory.Delete(dir, true);
                }
                catch { }   // in use by another open viewer window
            }
            string data = Path.Combine(root, RandomHex(8));
            Directory.CreateDirectory(data);
            dataLock = new FileStream(Path.Combine(data, ".inuse"), FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            return data;
        }

        static readonly HashSet<string> MenuKeep = new HashSet<string>(StringComparer.Ordinal)
        {
            "copy", "selectAll", "openLinkInNewWindow", "copyLinkLocation", "copyImage", "copyImageLocation",
            "saveImageAs", "saveMediaAs", "copyVideoFrame", "loop", "showAllControls", "back", "forward", "reload", "print"
        };

        static void TrimMenu(IList<CoreWebView2ContextMenuItem> items)
        {
            for (int i = items.Count - 1; i >= 0; i--)
                if (items[i].Kind != CoreWebView2ContextMenuItemKind.Separator &&
                    (items[i].Kind == CoreWebView2ContextMenuItemKind.Submenu || !MenuKeep.Contains(items[i].Name))) items.RemoveAt(i);
            // No separators at the ends or next to each other.
            for (int i = items.Count - 1; i >= 0; i--)
                if (items[i].Kind == CoreWebView2ContextMenuItemKind.Separator &&
                    (i == 0 || i == items.Count - 1 || items[i - 1].Kind == CoreWebView2ContextMenuItemKind.Separator)) items.RemoveAt(i);
        }

        static bool IsPrivate(string uri)
        {
            return uri.StartsWith(PrivateHost + "/", StringComparison.OrdinalIgnoreCase);
        }

        // Web and mail links open outside this window, and only after the user has seen the real address
        // (a link's text can show one address and point to another).
        void AskOpenOutside(string uri)
        {
            bool mail = uri.StartsWith("mailto:", StringComparison.OrdinalIgnoreCase);
            if (!(mail || uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                  uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase))) return;
            string shown;
            if (mail)
            {
                shown = DescribeMailLink(uri);
                if (shown == null)
                {
                    BeginInvoke((Action)(() => MessageBox.Show(this, "This e-mail link was not opened: it asks the mail app to attach a file " +
                        "or uses parts the viewer cannot show in full.", AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning)));
                    return;
                }
            }
            // A web address's site comes first, so shortening the end hides nothing about where it goes.
            else shown = uri.Length > 600 ? uri.Substring(0, 600) + "..." : uri;
            BeginInvoke((Action)(() =>
            {
                string question = (mail ? "Write an e-mail with your mail app?" : "Open this web address in your browser?") +
                                  "\n\n" + shown + "\n\nThis window never goes online; the link opens outside it.";
                if (MessageBox.Show(this, question, AppName, MessageBoxButtons.YesNo, MessageBoxIcon.Question,
                                    MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
                try { Process.Start(new ProcessStartInfo(uri) { UseShellExecute = true }); } catch { }
            }));
        }

        // A mail link as the question shows it: every recipient in full (To, Cc, Bcc), the subject and the start of
        // the text. Null - not opened - when it has any other part, such as attach= (some mail apps attach the named
        // file), or when its recipients are too long to show.
        static string DescribeMailLink(string uri)
        {
            string rest = uri.Substring("mailto:".Length);
            int q = rest.IndexOf('?');
            Dictionary<string, List<string>> parts = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
            try
            {
                parts["to"] = new List<string> { Uri.UnescapeDataString(q >= 0 ? rest.Substring(0, q) : rest) };
                if (q >= 0)
                    foreach (string pair in rest.Substring(q + 1).Split('&'))
                    {
                        if (pair.Length == 0) continue;
                        int eq = pair.IndexOf('=');
                        string name = Uri.UnescapeDataString(eq >= 0 ? pair.Substring(0, eq) : pair);
                        if (!Regex.IsMatch(name, "^(?i:to|cc|bcc|subject|body)$")) return null;
                        if (!parts.ContainsKey(name)) parts[name] = new List<string>();
                        parts[name].Add(Uri.UnescapeDataString(eq >= 0 ? pair.Substring(eq + 1) : ""));
                    }
            }
            catch (UriFormatException) { return null; }

            Func<string, string> oneLine = v => Regex.Replace(v, @"[\x00-\x1f\x7f-\x9f  ]+", " ").Trim();
            StringBuilder sb = new StringBuilder();
            foreach (string field in new[] { "to", "cc", "bcc" })
            {
                List<string> values;
                if (!parts.TryGetValue(field, out values)) continue;
                string all = oneLine(string.Join(", ", values.Where(v => v.Trim().Length > 0).ToArray()));
                if (all.Length == 0) continue;
                if (all.Length > 1000) return null;
                sb.Append(field == "to" ? "To: " : field == "cc" ? "Cc: " : "Bcc: ").Append(all).Append('\n');
            }
            if (sb.Length == 0) sb.Append("To: (nobody yet)\n");
            List<string> subject, body;
            if (parts.TryGetValue("subject", out subject))
            {
                string s = oneLine(string.Join(" ", subject.ToArray()));
                sb.Append("Subject: ").Append(s.Length > 200 ? s.Substring(0, 200) + "..." : s).Append('\n');
            }
            if (parts.TryGetValue("body", out body))
            {
                string b = oneLine(string.Join(" ", body.ToArray()));
                sb.Append("Text: ").Append(b.Length > 300 ? b.Substring(0, 300) + "..." : b).Append('\n');
            }
            return sb.ToString().TrimEnd('\n');
        }

        void OnRequest(object sender, CoreWebView2WebResourceRequestedEventArgs e)
        {
            // Hand the request line to the handler, then turn its HTTP-style response
            // (status, headers incl. Content-Security-Policy, body) into a WebView2 response.
            Uri u = new Uri(e.Request.Uri);
            // A video player asks for pieces of the file ("Range: bytes=start-end").
            string range = null;
            try { if (e.Request.Headers.Contains("Range")) range = e.Request.Headers.GetHeader("Range"); } catch { }
            if (range != null && !Regex.IsMatch(range, @"^bytes=\d{0,18}-\d{0,18}$")) range = null;
            // Set only by the viewer's own script (see PageHeader); passed on as the fixed value or not at all.
            bool fromPage = false;
            try { fromPage = e.Request.Headers.Contains(PageHeader) && e.Request.Headers.GetHeader(PageHeader) == "page"; } catch { }
            // Handle speech directly on the WebView UI thread. Only the viewer's own fetch
            // requests can carry PageHeader; document resources cannot invoke speech.
            if (fromPage && u.AbsolutePath == "/" + Token + "/speech")
            {
                string result = LocalSpeech.Request(n => HistoryQuery(u.Query, n));
                byte[] data = Encoding.UTF8.GetBytes(result);
                e.Response = env.CreateWebResourceResponse(new MemoryStream(data), 200, "OK",
                    "Content-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff");
                return;
            }
            // Reopening is an explicit page action. Create a fresh scope rather than extending this window's boundary.
            if (fromPage && u.AbsolutePath == "/" + Token + "/history-open")
            {
                string path = HistoryQuery(u.Query, "path");
                bool ok = HistoryFileValid(path);
                if (ok) app.Open(DocScope.For(Path.GetFullPath(path)));
                e.Response = env.CreateWebResourceResponse(new MemoryStream(), ok ? 204 : 404, ok ? "No Content" : "Not Found", "Content-Type: text/plain");
                return;
            }
            if (fromPage && u.AbsolutePath == "/" + Token + "/workspace-open")
            {
                string path = HistoryQuery(u.Query, "path"), name = HistoryQuery(u.Query, "name");
                bool ok = HistoryFileValid(path) && name != null && name.Length <= 80;
                if (ok)
                {
                    DocScope next = DocScope.For(Path.GetFullPath(path));
                    app.Show(new ViewerForm(next.StartUrl + "&workspace=" + Uri.EscapeDataString(name), next, app));
                }
                e.Response = env.CreateWebResourceResponse(new MemoryStream(), ok ? 204 : 404, ok ? "No Content" : "Not Found", "Content-Type: text/plain");
                return;
            }
            byte[] request = Encoding.ASCII.GetBytes(e.Request.Method + " " + u.PathAndQuery + " HTTP/1.1\r\n" +
                                                     (range != null ? "Range: " + range + "\r\n" : "") +
                                                     (fromPage ? PageHeader + ": page\r\n" : "") + "\r\n");
            InMemoryExchange io = new InMemoryExchange(request);
            try { HandleStream(io, scope); } catch { }
            e.Response = ToResponse(io.Output.ToArray());
        }

        static CoreWebView2WebResourceResponse ToResponse(byte[] raw)
        {
            int sep = -1;
            for (int i = 0; i + 3 < raw.Length; i++)
                if (raw[i] == 13 && raw[i + 1] == 10 && raw[i + 2] == 13 && raw[i + 3] == 10) { sep = i; break; }
            if (sep < 0) return env.CreateWebResourceResponse(null, 500, "Internal Error", "Content-Type: text/plain");

            string[] lines = Encoding.ASCII.GetString(raw, 0, sep).Split(new[] { "\r\n" }, StringSplitOptions.None);
            string[] status = lines[0].Split(new[] { ' ' }, 3);
            int code;
            if (status.Length < 2 || !int.TryParse(status[1], out code)) code = 500;
            StringBuilder headers = new StringBuilder();
            for (int i = 1; i < lines.Length; i++)
            {
                // Length and connection handling are WebView2's job here.
                if (lines[i].StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase) ||
                    lines[i].StartsWith("Connection:", StringComparison.OrdinalIgnoreCase)) continue;
                if (headers.Length > 0) headers.Append("\r\n");
                headers.Append(lines[i]);
            }
            MemoryStream body = new MemoryStream(raw, sep + 4, raw.Length - sep - 4, false);
            return env.CreateWebResourceResponse(body, code, status.Length > 2 ? status[2] : "", headers.ToString());
        }
    }

    // A stream that reads a prepared request and collects the response.
    class InMemoryExchange : Stream
    {
        readonly MemoryStream input;
        public readonly MemoryStream Output = new MemoryStream();
        public InMemoryExchange(byte[] request) { input = new MemoryStream(request); }
        public override int Read(byte[] buffer, int offset, int count) { return input.Read(buffer, offset, count); }
        public override int ReadByte() { return input.ReadByte(); }
        public override void Write(byte[] buffer, int offset, int count) { Output.Write(buffer, offset, count); }
        public override void Flush() { }
        public override bool CanRead { get { return true; } }
        public override bool CanWrite { get { return true; } }
        public override bool CanSeek { get { return false; } }
        public override long Length { get { throw new NotSupportedException(); } }
        public override long Position { get { throw new NotSupportedException(); } set { throw new NotSupportedException(); } }
        public override long Seek(long offset, SeekOrigin origin) { throw new NotSupportedException(); }
        public override void SetLength(long value) { throw new NotSupportedException(); }
    }

    // ------------------------------------------------------------------ request handler

    // One request in, one response out - for the window whose scope is given.
    static void HandleStream(Stream stream, DocScope scope)
    {
        string head = ReadHead(stream);
        if (head == null) return;

        string[] requestLine = head.Split(new[] { "\r\n" }, StringSplitOptions.None)[0].Split(' ');
        if (requestLine.Length < 2) { Send(stream, 400, "text/plain", Encoding.UTF8.GetBytes("Bad request"), null, false); return; }
        string method = requestLine[0];
        bool headOnly = method == "HEAD";
        if (method != "GET" && !headOnly) { Send(stream, 405, "text/plain", Encoding.UTF8.GetBytes("Method not allowed"), null, false); return; }

        string target = requestLine[1];
        string range = null;
        bool fromPage = false;
        foreach (string line in head.Split(new[] { "\r\n" }, StringSplitOptions.None))
        {
            if (line.StartsWith("Range:", StringComparison.OrdinalIgnoreCase)) range = line.Substring(6).Trim();
            if (line == PageHeader + ": page") fromPage = true;
        }
        int q = target.IndexOf('?');
        string path = q >= 0 ? target.Substring(0, q) : target;

        // Every address must start with this run's token.
        string prefix = "/" + Token + "/";
        if (!path.StartsWith(prefix, StringComparison.Ordinal)) { NotFound(stream); return; }
        string rest = path.Substring(prefix.Length);

        // Settings, file checks and status answer only the viewer's own script. A document's pictures, styles and
        // links reach these addresses too (e.g. "../pref?…" read against the page's address) but cannot add a header.
        if (!fromPage && !rest.StartsWith("app/", StringComparison.Ordinal) && !rest.StartsWith("fs/", StringComparison.Ordinal))
        {
            Send(stream, 403, "text/plain", Encoding.UTF8.GetBytes("Forbidden"), null, headOnly);
            return;
        }

        if (rest == "workspaces" && fromPage && !headOnly)
            Send(stream, 200, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(WorkspaceRequest(q >= 0 ? target.Substring(q) : "")), null, false);
        else if (rest == "history" && fromPage && !headOnly)
            Send(stream, 200, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(HistoryRequest(q >= 0 ? target.Substring(q) : "")), null, false);
        else if (rest == "firewall")
            Send(stream, 200, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(FirewallJson()), null, headOnly);
        else if (rest == "pref")
        {
            foreach (Match m in Regex.Matches(q >= 0 ? target.Substring(q + 1) : "", @"(?:^|&)(\w+)=(\w+)"))
                SavePref(m.Groups[1].Value, m.Groups[2].Value);
            Send(stream, 204, "text/plain", new byte[0], null, headOnly);
        }
        else if (rest == "webview2")
            Send(stream, 200, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(WebView2Json()), null, headOnly);
        else if (rest == "info") SendInfo(stream, headOnly, scope);
        else if (rest.StartsWith("app/", StringComparison.Ordinal)) SendAppFile(stream, Uri.UnescapeDataString(rest.Substring(4)), headOnly);
        else if (rest.StartsWith("fs/", StringComparison.Ordinal)) SendDiskFile(stream, Uri.UnescapeDataString(rest.Substring(3)), headOnly, range, scope);
        else if (rest.StartsWith("check/", StringComparison.Ordinal)) SendCheck(stream, Uri.UnescapeDataString(rest.Substring(6)), headOnly, scope);
        else NotFound(stream);
    }

    static string ReadHead(Stream s)
    {
        StringBuilder sb = new StringBuilder();
        int b;
        while ((b = s.ReadByte()) != -1)
        {
            sb.Append((char)b);
            if (sb.Length > 16384) return null;
            if (sb.Length >= 4 && sb[sb.Length - 1] == '\n' && sb[sb.Length - 2] == '\r' && sb[sb.Length - 3] == '\n' && sb[sb.Length - 4] == '\r')
                return sb.ToString();
        }
        return null;
    }

    // Page files and bundled libraries come only from the signed Content DLL, never from loose files.
    static void SendAppFile(Stream s, string name, bool headOnly)
    {
        bool lib = name.StartsWith("lib/", StringComparison.Ordinal);
        if (lib ? !LibTypes.Contains(Path.GetExtension(name)) : Array.IndexOf(AppFiles, name) < 0) { NotFound(s); return; }
        byte[] body = ContentFile(name);
        if (body == null) { NotFound(s); return; }

        string csp = null;
        if (name == "viewer.html")
        {
            // Apply saved view settings before the page is shown (no flash of the wrong theme/layout).
            StringBuilder attrs = new StringBuilder();
            foreach (KeyValuePair<string, string> p in LoadPrefs())
                attrs.Append(" data-").Append(p.Key).Append("=\"").Append(p.Value).Append('"');
            string html = Encoding.UTF8.GetString(body);
            if (attrs.Length > 0) html = html.Replace("<html lang=\"en\">", "<html lang=\"en\"" + attrs + ">");
            // The page's own policy allows file: for opening viewer.html straight from disk; not in the app.
            html = Regex.Replace(html, "<meta http-equiv=\"Content-Security-Policy\" content=\"[^\"]*\"",
                                 m => m.Value.Replace(" file:", ""));
            body = Encoding.UTF8.GetBytes(html);
            // Only the viewer's own script files and the bundled libraries may run; no inline code, and
            // nothing at all (scripts, styles, fonts, pictures, media) from an internet address.
            csp =
                "default-src 'none'; " +
                "script-src " + AppBase + "; " +
                "style-src 'self' 'unsafe-inline'; " +
                "font-src 'self' data:; " +
                "img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self'; " +
                "object-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'";
        }
        Send(s, 200, Mime(name), body, csp, headOnly);
    }

    // A checked file held open for reading. Its final path was checked against the stable, scope-lifetime root handle.
    sealed class ScopedFile : IDisposable
    {
        public readonly string Path;
        public readonly FileStream Content;

        public ScopedFile(string path, FileStream content)
        {
            Path = path;
            Content = content;
        }

        public void Dispose() { Content.Dispose(); }
    }

    // Opens and validates the file before returning it. The scope's anchored root handle stays open across
    // requests; the content handle prevents the checked file from being replaced while its bytes are read.
    static ScopedFile AllowedFile(Stream s, string webPath, bool headOnly, DocScope scope)
    {
        string full;
        try { full = Path.GetFullPath(webPath.Replace('/', '\\')); }
        catch { NotFound(s); return null; }

        string allowRoot = scope.AllowRoot;
        if (allowRoot == null || !scope.HasPinnedRoot || !IsUnder(full, allowRoot))
        {
            Send(s, 403, "text/plain", Encoding.UTF8.GetBytes("Forbidden"), null, headOnly);
            return null;
        }
        // Preserve the useful missing-file response before refusing unsupported types.
        if (!File.Exists(full)) { NotFound(s); return null; }
        if (!ServedTypes.Contains(Path.GetExtension(full)))
        {
            Send(s, 403, "text/plain", Encoding.UTF8.GetBytes("Forbidden"), null, headOnly);
            return null;
        }

        FileStream content = null;
        try
        {
            // No write/delete sharing: the checked file identity and its bytes remain stable through the read.
            content = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.Read);
            string real = RealPath(content.SafeFileHandle);
            if (real == null || !IsUnder(real, scope.RealAllowRoot))
            {
                content.Dispose();
                Send(s, 403, "text/plain", Encoding.UTF8.GetBytes("Forbidden"), null, headOnly);
                return null;
            }
            return new ScopedFile(full, content);
        }
        catch (FileNotFoundException) { if (content != null) content.Dispose(); NotFound(s); return null; }
        catch (DirectoryNotFoundException) { if (content != null) content.Dispose(); NotFound(s); return null; }
        catch (UnauthorizedAccessException) { if (content != null) content.Dispose(); Send(s, 403, "text/plain", Encoding.UTF8.GetBytes("Forbidden"), null, headOnly); return null; }
        catch { if (content != null) content.Dispose(); throw; }
    }

    static byte[] ReadBytes(Stream stream)
    {
        using (MemoryStream memory = new MemoryStream())
        {
            stream.CopyTo(memory);
            return memory.ToArray();
        }
    }

    // Microsoft Defender's real-time protection refused the read: "Operation did not complete successfully because
    // the file contains a virus" (ERROR_VIRUS_INFECTED) or "...was deleted" (ERROR_VIRUS_DELETED).
    static bool IsVirusError(Exception e)
    {
        int code = Marshal.GetHRForException(e) & 0xFFFF;
        return e is IOException && (code == 225 || code == 226);
    }

    static void SendDiskFile(Stream s, string webPath, bool headOnly, string range, DocScope scope)
    {
        ScopedFile scoped = AllowedFile(s, webPath, headOnly, scope);
        if (scoped == null) return;
        using (scoped)
        {
        string full = scoped.Path;
        FileStream file = scoped.Content;
        long length = file.Length;
        if (Path.GetExtension(full).Equals(".eml", StringComparison.OrdinalIgnoreCase) && length > (10L << 20))
        {
            Send(s, 413, "text/plain", Encoding.UTF8.GetBytes("Email exceeds 10 MB"), null, headOnly);
            return;
        }
        bool text = TextTypes.Contains(Path.GetExtension(full));
        if (text && length > MaxTextBytes)
        {
            Send(s, 413, "text/plain", Encoding.UTF8.GetBytes("File too large"), null, headOnly);
            return;
        }

        // Every file from disk is sandboxed with no script permission, so even an SVG opened
        // on its own (not as an <img>) can never run code.
        const string csp = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; font-src 'self'";
        // The version stamp lets the page notice when the file is saved again (auto-reload); a HEAD
        // request only asks for it, so the file itself is not read.
        string etag = "\"" + File.GetLastWriteTimeUtc(full).Ticks.ToString("x") + "-" + length.ToString("x") + "\"";
        if (!text) { SendMedia(s, full, file, csp, etag, headOnly, range); return; }
        string type = Path.GetExtension(full).Equals(".svg", StringComparison.OrdinalIgnoreCase) ? Mime(full) : "text/plain; charset=utf-8";
        byte[] bytes;
        try { bytes = headOnly ? new byte[0] : ReadBytes(file); }
        catch (IOException e)
        {
            if (!IsVirusError(e)) throw;
            Send(s, 451, "text/plain", Encoding.UTF8.GetBytes("Blocked by Microsoft Defender"), null, headOnly);
            return;
        }
        Send(s, 200, type, bytes, csp, headOnly, etag);
        }
    }

    // ------------------------------------------------------------------ where a file came from; Microsoft Defender
    // GET <token>/check/<path>, for the safety report: the file's Mark of the Web (the Zone.Identifier stream Windows
    // adds to a downloaded file: its zone and the address it came from) and what Microsoft Defender - or the antivirus
    // registered with Windows - says about its contents, asked through AMSI. All on this computer: nothing goes online,
    // and the file is only read, never run. Same rules as fs/: a file the page may have.
    static void SendCheck(Stream s, string webPath, bool headOnly, DocScope scope)
    {
        ScopedFile scoped = AllowedFile(s, webPath, headOnly, scope);
        if (scoped == null) return;
        using (scoped)
        {
        string full = scoped.Path;
        Dictionary<string, string> zone = ReadZone(full);
        string zoneId = null, host = null, referrer = null;
        if (zone != null)
        {
            zone.TryGetValue("ZoneId", out zoneId);
            zone.TryGetValue("HostUrl", out host);
            zone.TryGetValue("ReferrerUrl", out referrer);
        }
        int zoneNumber;
        if (zoneId == null || !int.TryParse(zoneId, out zoneNumber) || zoneNumber < 0 || zoneNumber > 4) zoneNumber = -1;

        // Text and Excel files are scanned (what the viewer reads); pictures, video and audio are only shown.
        string scan;
        long length = scoped.Content.Length;
        string ext = Path.GetExtension(full);
        // No larger than the viewer itself would read: text up to MaxTextBytes (it is also copied as UTF-16), Excel
        // up to MaxMediaBytes.
        if (!TextTypes.Contains(ext) && !ext.Equals(".xlsx", StringComparison.OrdinalIgnoreCase) && !ext.Equals(".pdf", StringComparison.OrdinalIgnoreCase) && !ext.Equals(".eml", StringComparison.OrdinalIgnoreCase)) scan = "notscanned";
        else if (length > (TextTypes.Contains(ext) ? MaxTextBytes : MaxMediaBytes)) scan = "toolarge";
        else
        {
            byte[] bytes = null;
            try { bytes = ReadBytes(scoped.Content); scan = "clean"; }
            catch (IOException e) { scan = IsVirusError(e) ? "malware" : "unavailable"; }
            catch (UnauthorizedAccessException) { scan = "unavailable"; }
            if (bytes != null)
            {
                scan = AmsiScan(bytes, full);
                // Scripts reach antivirus engines as UTF-16 text (that is how PowerShell and Windows Script Host hand
                // them over), so a text file is asked about in that form too.
                if (scan == "clean" && TextTypes.Contains(ext))
                {
                    string asText = AmsiScan(Encoding.Unicode.GetBytes(DecodeText(bytes)), full);
                    if (asText != "clean") scan = asText;
                }
            }
        }

        StringBuilder sb = new StringBuilder("{");
        sb.Append("\"zone\":").Append(zoneNumber).Append(',');
        sb.Append("\"host\":").Append(Json(Clip(host))).Append(',');
        sb.Append("\"referrer\":").Append(Json(Clip(referrer))).Append(',');
        sb.Append("\"scan\":").Append(Json(scan)).Append('}');
        Send(s, 200, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(sb.ToString()), null, headOnly);
        }
    }

    static string Clip(string v) { return v == null ? null : v.Length > 2000 ? v.Substring(0, 2000) : v; }

    // The file's text as the page reads it: a byte-order mark first, else UTF-8 (invalid bytes replaced).
    static string DecodeText(byte[] b)
    {
        if (b.Length >= 2 && b[0] == 0xFF && b[1] == 0xFE) return Encoding.Unicode.GetString(b, 2, b.Length - 2);
        if (b.Length >= 2 && b[0] == 0xFE && b[1] == 0xFF) return Encoding.BigEndianUnicode.GetString(b, 2, b.Length - 2);
        if (b.Length >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF) return Encoding.UTF8.GetString(b, 3, b.Length - 3);
        return Encoding.UTF8.GetString(b);
    }

    // The Zone.Identifier stream ("[ZoneTransfer] ZoneId=3 HostUrl=…"), as names and values; null if there is none.
    static Dictionary<string, string> ReadZone(string full)
    {
        using (SafeFileHandle h = CreateFileW(full + ":Zone.Identifier", 0x80000000 /* GENERIC_READ */, 7, IntPtr.Zero, 3 /* OPEN_EXISTING */, 0, IntPtr.Zero))
        {
            if (h.IsInvalid) return null;
            try
            {
                using (FileStream f = new FileStream(h, FileAccess.Read))
                {
                    byte[] buf = new byte[(int)Math.Min(f.Length, 65536)];
                    int got = 0, n;
                    while (got < buf.Length && (n = f.Read(buf, got, buf.Length - got)) > 0) got += n;
                    byte[] data = new byte[got];
                    Array.Copy(buf, data, got);
                    Dictionary<string, string> d = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    foreach (string line in DecodeText(data).Split('\r', '\n'))
                    {
                        int eq = line.IndexOf('=');
                        if (eq > 0) d[line.Substring(0, eq).Trim()] = line.Substring(eq + 1).Trim();
                    }
                    return d;
                }
            }
            catch (IOException) { return null; }
        }
    }

    // AMSI (Antimalware Scan Interface): the same check Windows gives scripts before they run, here only to tell
    // the reader. amsi.dll comes from System32 (DefaultDllImportSearchPaths above).
    [DllImport("amsi.dll", CharSet = CharSet.Unicode)]
    static extern int AmsiInitialize(string appName, out IntPtr context);
    [DllImport("amsi.dll")]
    static extern int AmsiOpenSession(IntPtr context, out IntPtr session);
    [DllImport("amsi.dll")]
    static extern void AmsiCloseSession(IntPtr context, IntPtr session);
    [DllImport("amsi.dll", CharSet = CharSet.Unicode)]
    static extern int AmsiScanBuffer(IntPtr context, byte[] buffer, uint length, string contentName, IntPtr session, out int result);

    static IntPtr amsiContext = IntPtr.Zero;
    static bool amsiTried;
    static readonly object amsiLock = new object();

    // "clean", "malware", "blocked" (an administrator's policy blocks such content) or "unavailable".
    static string AmsiScan(byte[] bytes, string name)
    {
        lock (amsiLock)
        {
            if (!amsiTried)
            {
                amsiTried = true;
                try { if (AmsiInitialize("Markdown Viewer", out amsiContext) != 0) amsiContext = IntPtr.Zero; }
                catch (Exception) { amsiContext = IntPtr.Zero; }       // no amsi.dll (older Windows)
            }
            if (amsiContext == IntPtr.Zero) return "unavailable";
            IntPtr session = IntPtr.Zero;
            try
            {
                if (AmsiOpenSession(amsiContext, out session) != 0) session = IntPtr.Zero;
                int result;
                if (AmsiScanBuffer(amsiContext, bytes, (uint)bytes.Length, name, session, out result) != 0) return "unavailable";
                return AmsiVerdict(result);
            }
            catch (Exception) { return "unavailable"; }
            finally { if (session != IntPtr.Zero) AmsiCloseSession(amsiContext, session); }
        }
    }

    // AMSI_RESULT: 0 clean, 1 not detected, 0x4000-0x4FFF blocked by an administrator, 32768 and up detected.
    static string AmsiVerdict(int result)
    {
        if (result >= 32768) return "malware";
        if (result >= 0x4000 && result <= 0x4FFF) return "blocked";
        return "clean";
    }

    // Pictures, video and audio. A player asks for pieces ("Range: bytes=start-end"), so a long video is
    // read a few megabytes at a time and seeking is immediate, whatever the file's size. A file is read
    // whole only when nothing asks for a piece, and then only up to MaxMediaBytes.
    const long MaxChunk = 4L << 20;

    static void SendMedia(Stream s, string full, FileStream f, string csp, string etag, bool headOnly, string range)
    {
        long len = f.Length, start = 0, end = len - 1;
        Match m = range == null ? Match.Empty : Regex.Match(range, @"^bytes=(\d{0,18})-(\d{0,18})$");
        bool partial = m.Success && (m.Groups[1].Length > 0 || m.Groups[2].Length > 0);
        if (partial)
        {
            if (m.Groups[1].Length == 0) start = Math.Max(0, len - long.Parse(m.Groups[2].Value));    // the last N bytes
            else
            {
                start = long.Parse(m.Groups[1].Value);
                if (m.Groups[2].Length > 0) end = Math.Min(long.Parse(m.Groups[2].Value), len - 1);
            }
            if (len == 0 || start >= len || start > end)
            {
                Send(s, 416, "text/plain", new byte[0], null, headOnly, null, "Content-Range: bytes */" + len + "\r\n");
                return;
            }
            end = Math.Min(end, start + MaxChunk - 1);
        }
        else if (len > MaxMediaBytes)
        {
            Send(s, 413, "text/plain", Encoding.UTF8.GetBytes("File too large"), null, headOnly);
            return;
        }

        byte[] body = new byte[0];
        if (!headOnly && len > 0)
        {
            body = new byte[end - start + 1];
            f.Seek(start, SeekOrigin.Begin);
            int read = 0;
            while (read < body.Length)
            {
                int n = f.Read(body, read, body.Length - read);
                if (n <= 0) break;
                read += n;
            }
        }
        string extra = "Accept-Ranges: bytes\r\n" + (partial ? "Content-Range: bytes " + start + "-" + end + "/" + len + "\r\n" : "");
        Send(s, partial ? 206 : 200, Mime(full), body, csp, headOnly, etag, extra);
    }

    static void SendInfo(Stream s, bool headOnly, DocScope scope)
    {
        List<string> files = new List<string>();
        if (scope.Dir != null) CollectMarkdown(scope.Dir, 0, files);

        StringBuilder sb = new StringBuilder("{");
        sb.Append("\"file\":").Append(Json(scope.File == null ? null : ToWeb(scope.File))).Append(',');
        sb.Append("\"dir\":").Append(Json(scope.Dir == null ? null : ToWeb(scope.Dir) + "/")).Append(',');
        sb.Append("\"repoRoot\":").Append(Json(scope.RepoRoot == null ? null : ToWeb(scope.RepoRoot) + "/")).Append(',');
        sb.Append("\"files\":[");
        for (int i = 0; i < files.Count; i++) { if (i > 0) sb.Append(','); sb.Append(Json(ToWeb(files[i]))); }
        sb.Append("],");
        List<string> served = new List<string>(ServedTypes);
        served.Sort(StringComparer.OrdinalIgnoreCase);
        string wvRuntime, wvSdk;
        WebView2Versions(out wvRuntime, out wvSdk);
        sb.Append("\"app\":{\"name\":").Append(Json(AppName))
          .Append(",\"version\":").Append(Json(AppVersion))
          .Append(",\"runtime\":").Append(Json(".NET Framework CLR " + Environment.Version))
          .Append(",\"installDir\":").Append(Json(appDir.TrimEnd('\\')))
          .Append(",\"readableFolder\":").Append(Json(scope.AllowRoot))
          .Append(",\"servedTypes\":").Append(Json(string.Join(" ", served.ToArray())))
          .Append(",\"webview2Runtime\":").Append(Json(wvRuntime))
          .Append(",\"webview2Sdk\":").Append(Json(wvSdk))
          .Append(",\"signature\":").Append(signature == null ? "null" :
              "{\"signer\":" + Json(signature.Signer) + ",\"thumbprint\":" + Json(signature.Thumbprint) +
              ",\"trusted\":" + (signature.Trusted ? "true" : "false") + ",\"content\":" + Json(ContentDll) + "}")
          .Append("}}");
        Send(s, 200, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(sb.ToString()), null, headOnly);
    }

    static void CollectMarkdown(string dir, int depth, List<string> files)
    {
        if (files.Count >= 2000) return;
        try
        {
            foreach (string f in Directory.GetFiles(dir))
            {
                string ext = Path.GetExtension(f).ToLowerInvariant();
                if (ServedTypes.Contains(ext)) files.Add(f);
                if (files.Count >= 2000) return;
            }
            if (depth >= 4) return;
            foreach (string d in Directory.GetDirectories(dir))
            {
                if (SkipDirs.Contains(Path.GetFileName(d))) continue;
                if ((File.GetAttributes(d) & FileAttributes.ReparsePoint) != 0) continue;
                CollectMarkdown(d, depth + 1, files);
            }
        }
        catch (UnauthorizedAccessException) { }
        catch (IOException) { }
    }

    static void NotFound(Stream s)
    {
        Send(s, 404, "text/plain", Encoding.UTF8.GetBytes("Not found"), null, false);
    }

    static void Send(Stream s, int status, string mime, byte[] body, string csp, bool headOnly, string etag = null, string extra = null)
    {
        string reason = status == 200 ? "OK" : status == 204 ? "No Content" : status == 206 ? "Partial Content"
                      : status == 403 ? "Forbidden" : status == 404 ? "Not Found" : status == 405 ? "Method Not Allowed"
                      : status == 413 ? "Payload Too Large" : status == 416 ? "Range Not Satisfiable"
                      : status == 451 ? "Blocked By Antivirus" : "Bad Request";
        StringBuilder h = new StringBuilder();
        h.Append("HTTP/1.1 ").Append(status).Append(' ').Append(reason).Append("\r\n");
        h.Append("Content-Type: ").Append(mime).Append("\r\n");
        h.Append("Cache-Control: no-store\r\n");
        h.Append("X-Content-Type-Options: nosniff\r\n");
        h.Append("Referrer-Policy: no-referrer\r\n");
        if (csp != null) h.Append("Content-Security-Policy: ").Append(csp).Append("\r\n");
        if (etag != null) h.Append("ETag: ").Append(etag).Append("\r\n");
        if (extra != null) h.Append(extra);
        h.Append("\r\n");
        byte[] hb = Encoding.ASCII.GetBytes(h.ToString());
        s.Write(hb, 0, hb.Length);
        if (!headOnly && body.Length > 0) s.Write(body, 0, body.Length);
        s.Flush();
    }

    // Named workspace records contain a document path and bounded view settings only.
    static readonly object workspaceLock = new object();
    static string WorkspaceEncode(string s) { return Convert.ToBase64String(Encoding.UTF8.GetBytes(s ?? "")); }
    static string WorkspaceDecode(string s) { return Encoding.UTF8.GetString(Convert.FromBase64String(s)); }
    static string WorkspaceRequest(string query)
    {
        lock (workspaceLock)
        {
            string file = Path.Combine(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), DataFolder), "workspaces.txt");
            var records = new SortedDictionary<string, string[]>(StringComparer.OrdinalIgnoreCase);
            try
            {
                if (File.Exists(file) && new FileInfo(file).Length < 200000)
                    foreach (string line in File.ReadAllLines(file).Take(50))
                    {
                        try
                        {
                            string[] f = line.Split('|');
                            if (f.Length != 3) continue;
                            string name = WorkspaceDecode(f[0]), path = WorkspaceDecode(f[1]), prefs = WorkspaceDecode(f[2]);
                            if (name.Length > 0 && name.Length <= 80 && path.Length <= 2048 && prefs.Length <= 200)
                                records[name] = new[] { path, prefs };
                        }
                        catch { }
                    }
                string action = HistoryQuery(query, "action"), key = HistoryQuery(query, "name");
                bool changed = false;
                if (action == "save")
                {
                    string path = HistoryQuery(query, "path"), prefs = HistoryQuery(query, "prefs") ?? "";
                    if (key != null && key.Length > 0 && key.Length <= 80 && !key.Any(char.IsControl) &&
                        HistoryFileValid(path) && prefs.Length <= 200 && (records.ContainsKey(key) || records.Count < 50))
                    { records[key] = new[] { Path.GetFullPath(path), prefs }; changed = true; }
                    else return "{\"error\":true}";
                }
                if (action == "delete" && key != null) changed = records.Remove(key);
                if (action == "rename")
                {
                    string next = HistoryQuery(query, "next");
                    if (key == null || !records.ContainsKey(key) || string.IsNullOrWhiteSpace(next) ||
                        next.Length > 80 || next.Any(char.IsControl) || records.ContainsKey(next)) return "{\"error\":true}";
                    records[next] = records[key]; records.Remove(key); changed = true;
                }
                if (changed)
                {
                    StringBuilder data = new StringBuilder();
                    foreach (var r in records)
                        data.Append(WorkspaceEncode(r.Key)).Append('|').Append(WorkspaceEncode(r.Value[0])).Append('|')
                            .Append(WorkspaceEncode(r.Value[1])).Append('\n');
                    Directory.CreateDirectory(Path.GetDirectoryName(file));
                    string temp = file + "." + RandomHex(8) + ".new";
                    try
                    {
                        using (FileStream fs = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                        using (StreamWriter w = new StreamWriter(fs, new UTF8Encoding(false))) w.Write(data.ToString());
                        if (File.Exists(file)) File.Replace(temp, file, null); else File.Move(temp, file);
                    }
                    finally { if (File.Exists(temp)) File.Delete(temp); }
                }
                StringBuilder json = new StringBuilder("{\"items\":[");
                bool first = true;
                foreach (var r in records)
                {
                    if (!first) json.Append(',');
                    first = false;
                    json.Append("{\"name\":").Append(Json(r.Key)).Append(",\"path\":").Append(Json(ToWeb(r.Value[0])))
                        .Append(",\"prefs\":").Append(Json(r.Value[1])).Append(",\"exists\":")
                        .Append(File.Exists(r.Value[0]) ? "true" : "false").Append('}');
                }
                return json.Append("]}").ToString();
            }
            catch { return "{\"error\":true}"; }
        }
    }

    // Local history contains paths and timestamps only. Reopening creates a new scope.
    static readonly object historyLock = new object();
    static string HistoryFile()
    {
        return Path.Combine(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), DataFolder), "history.txt");
    }
    static string HistoryQuery(string query, string name)
    {
        foreach (string part in (query ?? "").TrimStart('?').Split('&'))
        {
            int eq = part.IndexOf('=');
            if (eq > 0 && part.Substring(0, eq) == name)
                try { return Uri.UnescapeDataString(part.Substring(eq + 1).Replace('+', ' ')); } catch { return null; }
        }
        return null;
    }
    static bool HistoryFileValid(string path)
    {
        return path != null && path.Length <= 2048 && Regex.IsMatch(path, @"^[A-Za-z]:[\\/]") &&
               SingleInstance.IsViewable(path);
    }
    static string HistoryRequest(string query)
    {
        lock (historyLock)
        {
            bool enabled = true;
            int limit = 25;
            List<KeyValuePair<string, long>> entries = new List<KeyValuePair<string, long>>();
            string file = HistoryFile();
            try
            {
                if (File.Exists(file) && new FileInfo(file).Length < 300000)
                {
                    string[] lines = File.ReadAllLines(file);
                    if (lines.Length > 0)
                    {
                        string[] settings = lines[0].Split('|');
                        enabled = settings[0] != "off";
                        if (settings.Length > 1 && (settings[1] == "10" || settings[1] == "25" || settings[1] == "50")) limit = int.Parse(settings[1]);
                    }
                    foreach (string line in lines.Skip(1).Take(50))
                    {
                        string[] fields = line.Split('|');
                        long time;
                        if (fields.Length != 2 || !long.TryParse(fields[0], out time)) continue;
                        try
                        {
                            string path = Encoding.UTF8.GetString(Convert.FromBase64String(fields[1]));
                            if (Regex.IsMatch(path, @"^[A-Za-z]:[\\/]") && path.Length <= 2048)
                                entries.Add(new KeyValuePair<string, long>(path, time));
                        }
                        catch { }
                    }
                }
                string action = HistoryQuery(query, "action");
                bool changed = false;
                if (action == "clear") { entries.Clear(); changed = true; }
                if (action == "settings")
                {
                    enabled = HistoryQuery(query, "enabled") != "off";
                    string l = HistoryQuery(query, "limit");
                    if (l == "10" || l == "25" || l == "50") limit = int.Parse(l);
                    if (!enabled) entries.Clear();
                    changed = true;
                }
                if (action == "record" && enabled)
                {
                    string path = HistoryQuery(query, "path");
                    if (HistoryFileValid(path))
                    {
                        path = Path.GetFullPath(path);
                        entries.RemoveAll(e => string.Equals(e.Key, path, StringComparison.OrdinalIgnoreCase));
                        entries.Insert(0, new KeyValuePair<string, long>(path, (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds));
                        changed = true;
                    }
                }
                if (entries.Count > limit) entries.RemoveRange(limit, entries.Count - limit);
                if (changed)
                {
                    StringBuilder data = new StringBuilder((enabled ? "on" : "off") + "|" + limit + "\n");
                    foreach (var entry in entries)
                        data.Append(entry.Value).Append('|').Append(Convert.ToBase64String(Encoding.UTF8.GetBytes(entry.Key))).Append('\n');
                    Directory.CreateDirectory(Path.GetDirectoryName(file));
                    string temp = file + "." + RandomHex(8) + ".new";
                    try
                    {
                        using (FileStream fs = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                        using (StreamWriter writer = new StreamWriter(fs, new UTF8Encoding(false))) writer.Write(data.ToString());
                        if (File.Exists(file)) File.Replace(temp, file, null); else File.Move(temp, file);
                    }
                    finally { if (File.Exists(temp)) File.Delete(temp); }
                }
                StringBuilder json = new StringBuilder("{\"enabled\":" + (enabled ? "true" : "false") + ",\"limit\":" + limit + ",\"entries\":[");
                for (int i = 0; i < entries.Count; i++)
                {
                    if (i > 0) json.Append(',');
                    json.Append("{\"path\":").Append(Json(ToWeb(entries[i].Key))).Append(",\"time\":").Append(entries[i].Value)
                        .Append(",\"exists\":").Append(File.Exists(entries[i].Key) ? "true" : "false").Append('}');
                }
                return json.Append("]}").ToString();
            }
            catch { return "{\"error\":true,\"entries\":[]}"; }
        }
    }

    // ------------------------------------------------------------------ settings

    // View settings the page may store, with their allowed values (the first one is the default).
    static readonly Dictionary<string, string[]> PrefValues = new Dictionary<string, string[]>
    {
        { "theme",   new[] { "auto", "light", "dark" } },
        { "sidebar", new[] { "shown", "hidden" } },
        { "toc",     new[] { "shown", "hidden" } },
        { "hiddenchars", new[] { "off", "on" } },
        { "pictures", new[] { "shown", "blocked" } },
        { "size", new[] { "normal", "small", "large", "larger", "largest" } },
        { "width", new[] { "full", "normal", "wide" } },
        { "types", new[] { "all" }.Concat(Enumerable.Range(1, 65535).Select(i => "t" + i)).ToArray() }
    };
    static readonly object prefLock = new object();

    static string PrefsFile()
    {
        return Path.Combine(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), DataFolder), "settings.ini");
    }

    // Saved non-default values only (defaults need no attribute on the page).
    static Dictionary<string, string> LoadPrefs()
    {
        Dictionary<string, string> prefs = new Dictionary<string, string>();
        lock (prefLock)
        {
            string[] lines;
            try { lines = File.ReadAllLines(PrefsFile()); } catch { return prefs; }
            foreach (string line in lines)
            {
                int eq = line.IndexOf('=');
                if (eq <= 0) continue;
                string k = line.Substring(0, eq).Trim(), v = line.Substring(eq + 1).Trim();
                string[] allowed;
                if (PrefValues.TryGetValue(k, out allowed) && Array.IndexOf(allowed, v) > 0) prefs[k] = v;
            }
        }
        return prefs;
    }

    static void SavePref(string name, string value)
    {
        string[] allowed;
        if (!PrefValues.TryGetValue(name, out allowed) || Array.IndexOf(allowed, value) < 0) return;
        lock (prefLock)
        {
            try
            {
                Dictionary<string, string> prefs = LoadPrefs();
                prefs[name] = value;
                StringBuilder sb = new StringBuilder();
                foreach (KeyValuePair<string, string> p in prefs)
                    if (Array.IndexOf(PrefValues[p.Key], p.Value) > 0) sb.Append(p.Key).Append('=').Append(p.Value).Append("\r\n");
                // Written to a temporary file first and then swapped in, so a crash or power cut while saving
                // can never leave a half-written settings.ini (which would silently reset e.g. Pictures off).
                // The temporary file has a random name and must not exist yet (CreateNew): nothing can place a
                // file or link there beforehand to redirect the write.
                string file = PrefsFile(), temp = file + "." + RandomHex(8) + ".new";
                Directory.CreateDirectory(Path.GetDirectoryName(file));
                try
                {
                    using (FileStream fs = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                    using (StreamWriter w = new StreamWriter(fs, new UTF8Encoding(false)))
                        w.Write(sb.ToString());
                    if (File.Exists(file)) File.Replace(temp, file, null);
                    else File.Move(temp, file);
                }
                finally
                {
                    if (File.Exists(temp)) File.Delete(temp);
                }
            }
            catch { }
        }
    }

    // ------------------------------------------------------------------ helpers

    static string FindGitRoot(string dir)
    {
        DirectoryInfo d = new DirectoryInfo(dir);
        while (d != null)
        {
            if (Directory.Exists(Path.Combine(d.FullName, ".git")) || File.Exists(Path.Combine(d.FullName, ".git")))
                return d.FullName;
            d = d.Parent;
        }
        return null;
    }

    static bool IsUnder(string full, string root)
    {
        string r = root.TrimEnd('\\') + "\\";
        return full.StartsWith(r, StringComparison.OrdinalIgnoreCase);
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, uint size, uint flags);

    // Where a file or folder really is, after following junctions, symbolic links and short names
    // (null if it cannot be opened). Opening without read access does not download cloud files.
    static string RealPath(string path)
    {
        using (SafeFileHandle h = CreateFileW(path, 0, 7, IntPtr.Zero, 3 /* OPEN_EXISTING */, 0x02000000 /* BACKUP_SEMANTICS: folders too */, IntPtr.Zero))
        {
            if (h.IsInvalid) return null;
            return RealPath(h);
        }
    }

    static string RealPath(SafeFileHandle h)
    {
        StringBuilder sb = new StringBuilder(1024);
        uint n = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0);
        if (n == 0 || n >= sb.Capacity) return null;
        string p = sb.ToString();
        if (p.StartsWith(@"\\?\UNC\", StringComparison.Ordinal)) return @"\\" + p.Substring(8);
        if (p.StartsWith(@"\\?\", StringComparison.Ordinal)) return p.Substring(4);
        return p;
    }

    static string ToWeb(string p) { return p.Replace('\\', '/').TrimEnd('/'); }

    static string RandomHex(int bytes)
    {
        byte[] b = new byte[bytes];
        using (RandomNumberGenerator rng = RandomNumberGenerator.Create()) rng.GetBytes(b);
        return BitConverter.ToString(b).Replace("-", "").ToLowerInvariant();
    }

    static string Json(string s)
    {
        if (s == null) return "null";
        StringBuilder sb = new StringBuilder("\"");
        foreach (char c in s)
        {
            if (c == '"' || c == '\\') sb.Append('\\').Append(c);
            else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        return sb.Append('"').ToString();
    }

    static string Mime(string path)
    {
        switch (Path.GetExtension(path).ToLowerInvariant())
        {
            case ".html": case ".htm": return "text/html; charset=utf-8";
            case ".js": case ".mjs": return "text/javascript; charset=utf-8";
            case ".css": return "text/css; charset=utf-8";
            case ".json": return "application/json; charset=utf-8";
            case ".md": case ".markdown": case ".mdown": case ".mkd": case ".txt": return "text/plain; charset=utf-8";
            case ".png": return "image/png";
            case ".jpg": case ".jpeg": return "image/jpeg";
            case ".gif": return "image/gif";
            case ".webp": return "image/webp";
            case ".avif": return "image/avif";
            case ".bmp": return "image/bmp";
            case ".ico": return "image/x-icon";
            case ".svg": return "image/svg+xml";
            case ".mp4": return "video/mp4";
            case ".webm": return "video/webm";
            case ".mp3": return "audio/mpeg";
            case ".wav": return "audio/wav";
            case ".ogg": return "audio/ogg";
            case ".woff2": return "font/woff2";
            case ".woff": return "font/woff";
            case ".ttf": return "font/ttf";
            default: return "application/octet-stream";
        }
    }
}
