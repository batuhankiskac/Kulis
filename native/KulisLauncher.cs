// KulisLauncher.cs - Kulis.exe for the Windows download: starts `kulis window` with the bundled server and
// no console window, so Kulis opens like any other Windows app (Start menu, taskbar, its own icon).
//
// Built by the release workflow with the C# compiler that ships with Windows (.NET Framework csc, /target:winexe).
// Layout it expects next to itself: app\kulis-server.exe (setup/package.sh win-x64).
//
// Invariants:
//   - Starts exactly one process, `kulis-server.exe window` plus the user's own arguments; no shell.
//   - All behaviour (server, window, stop on close) lives in the server (go/cmd/kulis); this file only hides the console and
//     shows a message box when Kulis exits with an error.
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Windows.Forms;

static class KulisLauncher {
    [STAThread]
    static int Main(string[] args) {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        string server = Path.Combine(dir, "app", "kulis-server.exe");
        if (!File.Exists(server)) {
            MessageBox.Show("Kulis cannot find its files (app\\kulis-server.exe). Reinstall Kulis.", "Kulis", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
        var sb = new StringBuilder();
        sb.Append("window");
        foreach (string a in args) sb.Append(' ').Append(Quote(a));
        var psi = new ProcessStartInfo(server, sb.ToString()) {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardError = true,
            RedirectStandardOutput = true,
            WorkingDirectory = dir,
        };
        var tail = new StringBuilder();
        using (var p = new Process { StartInfo = psi }) {
            p.ErrorDataReceived += (s, e) => { if (e.Data != null) lock (tail) { tail.AppendLine(e.Data); if (tail.Length > 2000) tail.Remove(0, tail.Length - 2000); } };
            p.OutputDataReceived += (s, e) => { };
            p.Start();
            p.BeginErrorReadLine();
            p.BeginOutputReadLine();
            p.WaitForExit();
            if (p.ExitCode != 0) {
                string msg; lock (tail) msg = tail.ToString().Trim();
                MessageBox.Show(msg.Length > 0 ? msg : "Kulis stopped with exit code " + p.ExitCode + ".", "Kulis", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            return p.ExitCode;
        }
    }

    // Windows command-line quoting for CreateProcess (backslashes before quotes are doubled).
    static string Quote(string s) {
        if (s.Length > 0 && s.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return s;
        var b = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in s) {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { b.Append('\\', slashes * 2 + 1).Append('"'); slashes = 0; continue; }
            b.Append('\\', slashes).Append(c); slashes = 0;
        }
        b.Append('\\', slashes * 2).Append('"');
        return b.ToString();
    }
}
