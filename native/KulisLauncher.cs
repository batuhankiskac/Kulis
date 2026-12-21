// KulisLauncher.cs - Kulis.exe for the Windows download: starts `kulis window` with the bundled Node runtime and
// no console window, so Kulis opens like any other Windows app (Start menu, taskbar, its own icon).
//
// Built by the release workflow with the C# compiler that ships with Windows (.NET Framework csc, /target:winexe).
// Layout it expects next to itself: runtime\node.exe and app\bin\kulis.js (setup/package.sh win-x64).
//
// Invariants:
//   - Starts exactly one process, node.exe with `kulis.js window` plus the user's own arguments; no shell.
//   - All behaviour (server, window, stop on close) lives in bin/kulis.js; this file only hides the console and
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
        string node = Path.Combine(dir, "runtime", "node.exe");
        string script = Path.Combine(dir, "app", "bin", "kulis.js");
        if (!File.Exists(node) || !File.Exists(script)) {
            MessageBox.Show("Kulis cannot find its files (runtime\\node.exe, app\\bin\\kulis.js). Reinstall Kulis.", "Kulis", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
        var sb = new StringBuilder();
        sb.Append(Quote(script)).Append(" window");
        foreach (string a in args) sb.Append(' ').Append(Quote(a));
        var psi = new ProcessStartInfo(node, sb.ToString()) {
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
