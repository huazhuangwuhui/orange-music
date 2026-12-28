using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using OrangeJuiceMusic.Engine;
using OrangeJuiceMusic.Engine.Sources;

namespace OrangeJuiceMusic.Engine
{
    /// <summary>
    /// 独立宿主版的最小 ICzSource。与 CzEngine.cs 里的同名接口二进制无关：
    /// 本程序集不编入 CzEngine.cs（避免带入媒体代理、浏览器桥等桌面端依赖），
    /// 但共用的 TrackIndexService.cs 只认这个签名，所以在这里补一个。
    /// </summary>
    internal interface ICzSource
    {
        Task<bool> HandleAsync(CzRequest req, string path, CzResponse res);
    }
}

namespace CzIndexCloud
{
    /// <summary>
    /// 橙汁音乐 · 云端索引服务原型（方案 C 的服务端）。
    ///
    /// 把桌面端进程内的 TrackIndexService 原样抬成独立 HTTP 服务，接口契约不变：
    ///   /health                       健康检查（无需密钥）
    ///   /api/index/meta               索引版本 + 精简包说明
    ///   /api/index/status|search|fallback|artists|artist-songs|covers|artist-fill|reload
    ///   /api/index/pack?n=20000       按热度降序导出精简索引（title|author||sec|heat，gzip）
    ///                                 —— 给手机端内置「热门前 N 首」用，格式与现有 5 列解析兼容（专辑列为空）
    ///
    /// 鉴权：设置 --key / CZ_INDEX_KEY 后，除 /health 与 OPTIONS 外都要带
    ///       X-CZ-Key 头、Authorization: Bearer 或 ?key= 参数。
    /// 跨域：--cors * 或逗号分隔的 Origin 白名单。
    /// </summary>
    internal static class Program
    {
        private const string ServiceName = "cz-index-cloud";

        private static IndexCloudHost Host;

        private static int Main(string[] args)
        {
            string dataArg = null, seedArg = null, corsArg = null, keyArg = null;
            int? portArg = null;
            for (int i = 0; i < args.Length; i++)
            {
                var a = args[i];
                string Next() => i + 1 < args.Length ? args[++i] : null;
                switch (a)
                {
                    case "--data": dataArg = Next(); break;
                    case "--port": portArg = int.TryParse(Next(), out var p1) ? p1 : null; break;
                    case "--seed": seedArg = Next(); break;
                    case "--cors": corsArg = Next(); break;
                    case "--key": keyArg = Next(); break;
                    case "-h":
                    case "--help":
                        PrintHelp();
                        return 0;
                    default:
                        if (a.StartsWith("--", StringComparison.Ordinal))
                        {
                            Console.Error.WriteLine("[index-cloud] 未知参数: " + a);
                            PrintHelp();
                            return 2;
                        }
                        if (dataArg == null) dataArg = a;
                        else if (portArg == null && int.TryParse(a, out var p2)) portArg = p2;
                        break;
                }
            }

            string env(string k) => Environment.GetEnvironmentVariable(k);

            var dataDir = Path.GetFullPath(dataArg ?? env("CZ_DATA") ?? Path.Combine(Directory.GetCurrentDirectory(), "data"));
            int port = portArg != null ? portArg.Value : (int.TryParse(env("CZ_INDEX_PORT") ?? "", out var ep) ? ep : 8787);
            var seed = seedArg ?? env("CZ_INDEX_SEED");
            var cors = corsArg ?? env("CZ_INDEX_CORS") ?? "";
            var key = keyArg ?? env("CZ_INDEX_KEY") ?? "";

            try { Directory.CreateDirectory(dataDir); }
            catch (Exception ex)
            {
                Console.Error.WriteLine("[index-cloud] 无法创建数据目录 " + dataDir + "：" + ex.Message);
                return 2;
            }
            Environment.SetEnvironmentVariable("CZ_DATA", dataDir);

            var seedDst = Path.Combine(dataDir, "index-tracks.txt");
            if (!string.IsNullOrEmpty(seed))
            {
                seed = Path.GetFullPath(seed);
                if (string.Equals(seed, Path.GetFullPath(seedDst), StringComparison.OrdinalIgnoreCase))
                {
                    // 种子就是数据目录里的文件，无需复制
                }
                else if (!File.Exists(seed))
                {
                    Console.Error.WriteLine("[index-cloud] 种子文件不存在: " + seed);
                    return 2;
                }
                else if (!File.Exists(seedDst))
                {
                    File.Copy(seed, seedDst);
                    Console.WriteLine("[index-cloud] 已放入种子索引: " + seed + " → " + seedDst);
                }
                else
                {
                    Console.WriteLine("[index-cloud] 数据目录已有 index-tracks.txt，忽略 --seed（更新请替换文件后调 /api/index/reload）");
                }
            }
            if (!File.Exists(seedDst) && !File.Exists(Path.Combine(dataDir, "index-fallback.txt")))
            {
                Console.Error.WriteLine("[index-cloud] 找不到索引文件: " + seedDst
                    + "\n  请用 --seed <index-tracks.txt> 指定种子，或把文件放到该位置。");
                return 2;
            }

            // 云端宿主没有桌面端的 /api/nc|qq 实时搜索，LiveSearchAsync 默认不发请求；
            // 若要接入上游引擎，可把 CZ_INDEX_LIVE_BASE 指向一个完整的橙汁引擎地址。
            var liveBase = env("CZ_INDEX_LIVE_BASE") ?? "";
            var index = new TrackIndexService(() => liveBase);
            Host = new IndexCloudHost(index, dataDir, cors, key);

            CzHttpServer server;
            try
            {
                server = new CzHttpServer(port, HandleAsync, true);
                server.Start();
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("[index-cloud] 启动失败（端口 " + port + "）：" + ex.Message);
                return 3;
            }

            Console.WriteLine("[index-cloud] " + ServiceName + " 监听 http://0.0.0.0:" + server.Port
                + "  data=" + dataDir
                + "  key=" + (string.IsNullOrEmpty(Host.Key) ? "off" : "on")
                + "  cors=" + (Host.CorsAny ? "*" : (Host.CorsList.Length == 0 ? "off" : string.Join(",", Host.CorsList))));
            Console.Out.Flush();

            using var quit = new ManualResetEventSlim(false);
            Console.CancelKeyPress += (_, e) => { e.Cancel = true; quit.Set(); };
            AppDomain.CurrentDomain.ProcessExit += (_, _) => { try { quit.Set(); } catch { } };
            quit.Wait();
            server.Dispose();
            return 0;
        }

        private static void PrintHelp()
        {
            Console.WriteLine(string.Join("\n", new[]
            {
                "用法: index-cloud [选项]",
                "  --data <dir>    数据目录（默认 ./data 或 CZ_DATA）",
                "  --port <port>   监听端口（默认 8787 或 CZ_INDEX_PORT）",
                "  --seed <file>   首次运行时把索引文件放入数据目录（CZ_INDEX_SEED）",
                "  --cors <list>   * 或逗号分隔的 Origin 白名单（CZ_INDEX_CORS）",
                "  --key <key>     API 密钥（CZ_INDEX_KEY）；不设则本地免鉴权",
                "  环境变量 CZ_INDEX_LIVE_BASE 可指向完整橙汁引擎，启用实时补搜"
            }));
        }

        /* ================= HTTP 入口 ================= */

        private static async Task HandleAsync(CzRequest req, CzResponse res)
        {
            try
            {
                var host = Host;
                var origin = req.Header("Origin") ?? "";
                if (origin.Length > 0 && host.CorsAllowed(origin))
                {
                    res.SetHeader("Access-Control-Allow-Origin", host.CorsAny ? "*" : origin);
                    res.SetHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
                    res.SetHeader("Access-Control-Allow-Headers", "X-CZ-Key, Authorization, Content-Type");
                    res.SetHeader("Access-Control-Max-Age", "86400");
                    if (!host.CorsAny) res.SetHeader("Vary", "Origin");
                }
                if (req.Method == "OPTIONS")
                {
                    res.SetHeader("Allow", "GET, OPTIONS");
                    res.SetText("", "text/plain; charset=utf-8", 204);
                    return;
                }

                var path = req.Path;
                if (path == "/health")
                {
                    host.HandleHealth(res);
                    return;
                }
                if (path == "/")
                {
                    res.SetJson(new JsonObject
                    {
                        ["ok"] = true,
                        ["service"] = ServiceName,
                        ["meta"] = "/api/index/meta"
                    });
                    return;
                }
                if (!host.Authorized(req))
                {
                    res.SetHeader("WWW-Authenticate", "Bearer realm=\"cz-index\"");
                    res.SetJson(new JsonObject
                    {
                        ["ok"] = false, ["code"] = -401,
                        ["message"] = "需要访问密钥：X-CZ-Key 头、Authorization: Bearer 或 ?key="
                    }, 401);
                    return;
                }

                if (path == "/api/index/meta") { host.HandleMeta(res); return; }
                if (path == "/api/index/pack") { host.HandlePack(req, res); return; }
                if (await host.Index.HandleAsync(req, path, res)) return;

                res.SetJson(new JsonObject { ["ok"] = false, ["code"] = -404, ["message"] = "接口不存在" }, 404);
            }
            catch (Exception ex)
            {
                CzLog.Error("error", "index-cloud", req.Path + " → " + ex.Message, ex.ToString());
                if (!res.Started) res.Error(ex.Message);
            }
        }
    }

    /// <summary>云端宿主：鉴权 / CORS / 精简包导出，其余路由交给共用的 TrackIndexService</summary>
    internal sealed class IndexCloudHost
    {
        private const string PackSchema = "slim5-empty-album";

        private sealed class PackResult
        {
            public byte[] Plain;
            public byte[] Gzip;
            public string Sha;
            public int Count;
        }

        public TrackIndexService Index { get; }
        public string DataDir { get; }
        public string Key { get; }
        public bool CorsAny { get; }
        public string[] CorsList { get; }

        private readonly DateTime _startedAt = DateTime.UtcNow;
        private readonly object _packLock = new();
        private readonly Dictionary<string, PackResult> _packCache = new(StringComparer.Ordinal);
        private readonly object _verLock = new();
        private string _ver;
        private string _verStamp;

        public IndexCloudHost(TrackIndexService index, string dataDir, string cors, string key)
        {
            Index = index;
            DataDir = dataDir;
            Key = key ?? "";
            var parts = (cors ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries)
                .Select(x => x.Trim()).Where(x => x.Length > 0).ToArray();
            CorsAny = parts.Contains("*");
            CorsList = parts;
        }

        /* ---------------- 鉴权 / CORS ---------------- */

        public bool CorsAllowed(string origin)
        {
            if (CorsList.Length == 0 || string.IsNullOrEmpty(origin)) return false;
            if (CorsAny) return true;
            foreach (var c in CorsList)
                if (string.Equals(c, origin, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        public bool Authorized(CzRequest req)
        {
            if (string.IsNullOrEmpty(Key)) return true;
            var got = req.Header("X-CZ-Key");
            if (string.IsNullOrEmpty(got))
            {
                var auth = req.Header("Authorization") ?? "";
                if (auth.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)) got = auth.Substring(7).Trim();
            }
            if (string.IsNullOrEmpty(got)) got = req.Q("key") ?? "";
            if (string.IsNullOrEmpty(got)) return false;
            var a = Encoding.UTF8.GetBytes(got);
            var b = Encoding.UTF8.GetBytes(Key);
            return a.Length == b.Length && CryptographicOperations.FixedTimeEquals(a, b);
        }

        /* ---------------- 版本 / 精简包 ---------------- */

        private string SeedFile => Path.Combine(DataDir, "index-tracks.txt");
        private string FallbackFile => Path.Combine(DataDir, "index-fallback.txt");

        private string FilesStamp()
        {
            static string One(string f)
            {
                try
                {
                    if (!File.Exists(f)) return "-";
                    var fi = new FileInfo(f);
                    return fi.Length.ToString(CultureInfo.InvariantCulture) + "@" + fi.LastWriteTimeUtc.Ticks.ToString(CultureInfo.InvariantCulture);
                }
                catch { return "-"; }
            }
            return One(SeedFile) + ";" + One(FallbackFile);
        }

        /// <summary>索引内容指纹（seed + fallback 的 sha256 前 16 位），文件变了会自动重算</summary>
        public string EnsureVersion()
        {
            var stamp = FilesStamp();
            lock (_verLock)
            {
                if (_ver != null && _verStamp == stamp) return _ver;
                using var ih = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
                var buf = new byte[81920];
                foreach (var f in new[] { SeedFile, FallbackFile })
                {
                    try
                    {
                        if (!File.Exists(f)) continue;
                        using var fs = File.OpenRead(f);
                        int r;
                        while ((r = fs.Read(buf, 0, buf.Length)) > 0) ih.AppendData(buf, 0, r);
                    }
                    catch { }
                }
                _ver = Convert.ToHexString(ih.GetHashAndReset()).ToLowerInvariant().Substring(0, 16);
                _verStamp = stamp;
                return _ver;
            }
        }

        public void HandleHealth(CzResponse res)
        {
            res.SetJson(new JsonObject
            {
                ["ok"] = true,
                ["service"] = "cz-index-cloud",
                ["version"] = EnsureVersion(),
                ["uptimeSec"] = (long)(DateTime.UtcNow - _startedAt).TotalSeconds
            });
        }

        public void HandleMeta(CzResponse res)
        {
            long bytes = 0;
            try { if (File.Exists(SeedFile)) bytes = new FileInfo(SeedFile).Length; } catch { }
            res.SetHeader("Cache-Control", "no-cache");
            res.SetJson(new JsonObject
            {
                ["ok"] = true,
                ["service"] = "cz-index-cloud",
                ["version"] = EnsureVersion(),
                ["schema"] = PackSchema,
                ["pack"] = new JsonObject
                {
                    ["url"] = "/api/index/pack",
                    ["defaultN"] = 20000,
                    ["minN"] = 500,
                    ["maxN"] = 200000,
                    ["encoding"] = "gzip"
                },
                ["index"] = new JsonObject
                {
                    ["seedBytes"] = bytes,
                    ["fallback"] = File.Exists(FallbackFile)
                }
            });
        }

        /// <summary>按热度降序导出前 n 首的精简索引：title|author||sec|heat（专辑列为空，5 列与现有解析器兼容）</summary>
        public void HandlePack(CzRequest req, CzResponse res)
        {
            int n = req.QInt("n", 20000);
            if (n < 500) n = 500;
            if (n > 200000) n = 200000;
            bool plain = req.Q("plain", "0") == "1";

            var pr = BuildPack(n);
            res.SetHeader("ETag", "\"" + pr.Sha + "\"");
            res.SetHeader("Cache-Control", "public, max-age=300");
            res.SetHeader("X-CZ-Count", pr.Count.ToString(CultureInfo.InvariantCulture));
            res.SetHeader("X-CZ-Schema", PackSchema);
            res.SetHeader("X-CZ-Version", EnsureVersion());
            if (plain)
            {
                res.SetBytes(pr.Plain, "text/plain; charset=utf-8");
            }
            else
            {
                res.SetHeader("Content-Encoding", "gzip");
                res.SetHeader("Vary", "Accept-Encoding");
                res.SetBytes(pr.Gzip, "text/plain; charset=utf-8");
            }
        }

        private PackResult BuildPack(int n)
        {
            var cacheKey = n.ToString(CultureInfo.InvariantCulture) + "|" + FilesStamp();
            lock (_packLock)
            {
                if (_packCache.TryGetValue(cacheKey, out var hit)) return hit;
            }

            var rows = new List<(int Heat, string Title, string Line)>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            void AddFile(string path)
            {
                if (!File.Exists(path)) return;
                foreach (var line in File.ReadLines(path, Encoding.UTF8))
                {
                    if (line.Length == 0 || line[0] == '#') continue;
                    var p = line.Split('|');
                    if (p.Length < 4) continue;
                    var title = p[0].Trim();
                    var author = p[1].Trim();
                    if (title.Length == 0 || author.Length == 0) continue;
                    if (!int.TryParse(p[3].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out int sec)) continue;
                    if (sec < 10 || sec > 3600) continue;
                    int heat = 0;
                    if (p.Length > 4) int.TryParse(p[4].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out heat);
                    if (heat < 0) heat = 0;
                    if (!seen.Add(title + "|" + author)) continue;
                    var outLine = title + "|" + author + "||"
                        + sec.ToString(CultureInfo.InvariantCulture) + "|"
                        + heat.ToString(CultureInfo.InvariantCulture);
                    rows.Add((heat, title, outLine));
                }
            }
            AddFile(SeedFile);
            AddFile(FallbackFile);

            var top = rows.OrderByDescending(x => x.Heat).ThenBy(x => x.Title, StringComparer.Ordinal)
                .Take(n).ToList();
            var sb = new StringBuilder(top.Count * 32);
            foreach (var r in top) sb.Append(r.Line).Append('\n');
            var plainBytes = Encoding.UTF8.GetBytes(sb.ToString());

            byte[] gzBytes;
            using (var ms = new MemoryStream())
            {
                using (var gs = new GZipStream(ms, CompressionLevel.SmallestSize, leaveOpen: true))
                    gs.Write(plainBytes, 0, plainBytes.Length);
                gzBytes = ms.ToArray();
            }

            var sha = Convert.ToHexString(SHA256.HashData(plainBytes)).ToLowerInvariant().Substring(0, 16);
            var pr = new PackResult { Plain = plainBytes, Gzip = gzBytes, Sha = sha, Count = top.Count };
            lock (_packLock)
            {
                if (_packCache.Count >= 8) _packCache.Clear();
                _packCache[cacheKey] = pr;
            }
            return pr;
        }
    }
}
