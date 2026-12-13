using System;
using System.IO;
using System.Net.Http;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Tasks;

namespace OrangeJuiceMusic.Engine
{
    /// <summary>
    /// 引擎自检：起一个真实的本地引擎，用 HTTP 打一遍关键路径。
    /// 运行：dotnet run  （工作目录 tools/engine-check）
    /// </summary>
    internal static class Program
    {
        private static int _pass, _fail;

        private static async Task<int> Main()
        {
            Console.OutputEncoding = Encoding.UTF8;

            var root = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", ".."));
            var webRoot = Path.Combine(root, "engine", "src");
            if (!Directory.Exists(webRoot))
            {
                Console.WriteLine("找不到前端目录: " + webRoot);
                return 2;
            }
            Environment.SetEnvironmentVariable("CZ_WEB_ROOT", webRoot);
            Environment.SetEnvironmentVariable("CZ_DATA", Path.Combine(Path.GetTempPath(), "cz-engine-test"));

            using var engine = new CzEngine(0);
            engine.Start();
            var baseUrl = engine.BaseUrl;
            Console.WriteLine("引擎已启动 " + baseUrl + "\n");

            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(20) };

            await Check("GET / 返回首页", async () =>
            {
                var r = await http.GetAsync(baseUrl);
                var html = await r.Content.ReadAsStringAsync();
                return r.IsSuccessStatusCode
                       && html.Contains("<html", StringComparison.OrdinalIgnoreCase)
                       && html.Contains("橙汁", StringComparison.Ordinal);
            });

            await Check("GET /api/version 返回版本号", async () =>
            {
                var r = await http.GetAsync(baseUrl + "api/version");
                var text = await r.Content.ReadAsStringAsync();
                var node = JsonNode.Parse(text);
                var v = node?["version"]?.ToString() ?? "";
                Console.WriteLine("    version = " + v);
                return r.IsSuccessStatusCode && System.Text.RegularExpressions.Regex.IsMatch(v, @"^\d+\.\d+\.\d+\.\d+$");
            });

            await Check("GET /api/status 返回 logged/profile", async () =>
            {
                var r = await http.GetAsync(baseUrl + "api/status");
                var node = JsonNode.Parse(await r.Content.ReadAsStringAsync());
                return r.IsSuccessStatusCode && node?["logged"] != null;
            });

            await Check("GET /api/library 返回默认结构", async () =>
            {
                var r = await http.GetAsync(baseUrl + "api/library");
                var node = JsonNode.Parse(await r.Content.ReadAsStringAsync());
                return r.IsSuccessStatusCode && node?["favorites"] is JsonArray && node?["settings"] != null;
            });

            await Check("POST /api/library 能落盘", async () =>
            {
                var body = "{\"favorites\":[{\"id\":\"t1\"}],\"history\":[],\"playlists\":[],\"settings\":{\"theme\":\"dark\",\"quality\":\"high\"}}";
                var r = await http.PostAsync(baseUrl + "api/library",
                    new StringContent(body, Encoding.UTF8, "application/json"));
                var node = JsonNode.Parse(await r.Content.ReadAsStringAsync());
                return r.IsSuccessStatusCode && node?["ok"]?.GetValue<bool>() == true;
            });

            await Check("POST 后 GET /api/library 读回一致", async () =>
            {
                var r = await http.GetAsync(baseUrl + "api/library");
                var node = JsonNode.Parse(await r.Content.ReadAsStringAsync());
                var arr = node?["favorites"] as JsonArray;
                return arr != null && arr.Count == 1 && arr[0]?["id"]?.ToString() == "t1";
            });

            await Check("POST /api/log 写入日志", async () =>
            {
                var r = await http.PostAsync(baseUrl + "api/log",
                    new StringContent("{\"level\":\"error\",\"source\":\"selftest\",\"message\":\"测试日志\"}", Encoding.UTF8, "application/json"));
                var node = JsonNode.Parse(await r.Content.ReadAsStringAsync());
                return r.IsSuccessStatusCode && node?["ok"]?.GetValue<bool>() == true;
            });

            await Check("GET /api/log 能读回刚写的日志", async () =>
            {
                var r = await http.GetAsync(baseUrl + "api/log");
                var node = JsonNode.Parse(await r.Content.ReadAsStringAsync());
                var text = node?["text"]?.ToString() ?? "";
                return r.IsSuccessStatusCode && text.Contains("测试日志");
            });

            await Check("未知接口返回 404", async () =>
            {
                var r = await http.GetAsync(baseUrl + "api/not-exist");
                return (int)r.StatusCode == 404;
            });

            await Check("目录穿越被拦截", async () =>
            {
                try
                {
                    var r = await http.GetAsync(baseUrl + "..%2f..%2fversion.txt");
                    return (int)r.StatusCode == 403 || (int)r.StatusCode == 404;
                }
                catch { return true; }
            });

            await Check("非法图片 URL 返回占位图而非错误", async () =>
            {
                var r = await http.GetAsync(baseUrl + "img?url=not-a-url");
                var ct = r.Content.Headers.ContentType?.MediaType ?? "";
                var bytes = await r.Content.ReadAsByteArrayAsync();
                return r.IsSuccessStatusCode && ct.Contains("svg") && bytes.Length > 100;
            });

            await Check("真实封面代理可取回图片", async () =>
            {
                var target = "https://p2.music.126.net/6y-UleORITEDbvrOLV0Q8A==/5639395138885805.jpg";
                var r = await http.GetAsync(baseUrl + "img?url=" + Uri.EscapeDataString(target));
                var ct = r.Content.Headers.ContentType?.MediaType ?? "";
                var bytes = await r.Content.ReadAsByteArrayAsync();
                Console.WriteLine("    " + (int)r.StatusCode + " " + ct + " " + bytes.Length + " bytes");
                return r.IsSuccessStatusCode && bytes.Length > 1000 && ct.StartsWith("image/");
            });

            await Check("静态资源带正确 MIME", async () =>
            {
                var r = await http.GetAsync(baseUrl + "styles.css");
                var ct = r.Content.Headers.ContentType?.MediaType ?? "";
                return r.IsSuccessStatusCode && ct == "text/css";
            });

            Console.WriteLine();
            Console.WriteLine($"通过 {_pass} / {_pass + _fail}");
            return _fail == 0 ? 0 : 1;
        }

        private static async Task Check(string name, Func<Task<bool>> fn)
        {
            try
            {
                var ok = await fn();
                if (ok) { _pass++; Console.WriteLine("  ✓ " + name); }
                else { _fail++; Console.WriteLine("  ✗ " + name); }
            }
            catch (Exception ex)
            {
                _fail++;
                Console.WriteLine("  ✗ " + name + "  → " + ex.Message);
            }
        }
    }
}
