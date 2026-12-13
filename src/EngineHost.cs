using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace OrangeJuiceMusic
{
    /// <summary>
    /// 本地播放引擎的宿主：拉起 bundled node.exe 运行 engine/server.js，
    /// 读取它输出的端口，界面通过 WebView2 访问该端口。
    /// </summary>
    internal sealed class EngineHost : IDisposable
    {
        private Process _proc;
        private string _baseUrl;

        public string BaseUrl => _baseUrl;
        public bool IsRunning => _proc != null && !_proc.HasExited;

        /// <summary>用户数据目录：%LOCALAPPDATA%\OrangeJuiceMusic\data</summary>
        public static string DataDir => Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "OrangeJuiceMusic", "data");

        public static string EngineDir => Path.Combine(AppContext.BaseDirectory, "engine");

        public async Task<bool> StartAsync(int timeoutMs = 30000)
        {
            var node = Path.Combine(EngineDir, "node.exe");
            var server = Path.Combine(EngineDir, "server.js");
            if (!File.Exists(node)) { App.Log("engine: node.exe 缺失 " + node); return false; }
            if (!File.Exists(server)) { App.Log("engine: server.js 缺失 " + server); return false; }

            Directory.CreateDirectory(DataDir);
            SeedData();

            var psi = new ProcessStartInfo
            {
                FileName = node,
                Arguments = "\"" + server + "\"",
                WorkingDirectory = EngineDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                RedirectStandardInput = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };
            psi.Environment["CZ_DATA"] = DataDir;
            psi.Environment["CZ_WATCH_STDIN"] = "1";
            psi.Environment["CZ_PARENT_PID"] = Environment.ProcessId.ToString();
            psi.Environment["NODE_ENV"] = "production";

            var ready = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);

            _proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
            _proc.OutputDataReceived += (s, e) =>
            {
                var line = e.Data;
                if (string.IsNullOrWhiteSpace(line)) return;
                App.Log("engine> " + line);
                if (line.StartsWith("CZ_PORT ", StringComparison.Ordinal))
                {
                    var port = line.Substring(8).Trim();
                    if (int.TryParse(port, out var p) && p > 0)
                    {
                        _baseUrl = "http://127.0.0.1:" + p + "/";
                        ready.TrySetResult(true);
                    }
                }
            };
            _proc.ErrorDataReceived += (s, e) =>
            {
                if (!string.IsNullOrWhiteSpace(e.Data)) App.Log("engine! " + e.Data);
            };
            _proc.Exited += (s, e) => App.Log("engine: 进程退出 code=" + (_proc?.HasExited == true ? _proc.ExitCode : -1));

            try
            {
                if (!_proc.Start()) { App.Log("engine: Start 返回 false"); return false; }
            }
            catch (Exception ex)
            {
                App.Log("engine: 启动失败 " + ex);
                return false;
            }
            _proc.BeginOutputReadLine();
            _proc.BeginErrorReadLine();

            var done = await Task.WhenAny(ready.Task, Task.Delay(timeoutMs));
            if (done != ready.Task || string.IsNullOrEmpty(_baseUrl))
            {
                App.Log("engine: 等待端口超时");
                return false;
            }
            // 等 HTTP 真正可访问
            for (int i = 0; i < 40; i++)
            {
                if (await ProbeAsync(_baseUrl + "api/status")) return true;
                await Task.Delay(200);
            }
            return !string.IsNullOrEmpty(_baseUrl);
        }

        private static async Task<bool> ProbeAsync(string url)
        {
            try
            {
                using var http = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromSeconds(3) };
                var r = await http.GetAsync(url);
                return r.IsSuccessStatusCode;
            }
            catch { return false; }
        }

        /// <summary>首次运行时把随包的初始数据（登录凭证/歌单/设置）铺到用户目录</summary>
        private static void SeedData()
        {
            try
            {
                var seed = Path.Combine(EngineDir, "seed");
                if (!Directory.Exists(seed)) return;
                foreach (var f in Directory.GetFiles(seed))
                {
                    var target = Path.Combine(DataDir, Path.GetFileName(f));
                    if (!File.Exists(target)) File.Copy(f, target, false);
                }
            }
            catch (Exception ex) { App.Log("seed 失败 " + ex.Message); }
        }

        public void Dispose()
        {
            var p = _proc;
            _proc = null;
            if (p == null) return;
            try
            {
                if (!p.HasExited)
                {
                    try { p.StandardInput.WriteLine("shutdown"); p.StandardInput.Flush(); } catch { }
                    if (!p.WaitForExit(1500))
                    {
                        try { p.Kill(true); } catch { }
                    }
                }
            }
            catch { }
            try { p.Dispose(); } catch { }
        }
    }
}
