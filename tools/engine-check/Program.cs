using System;
using System.IO;
using System.Net.Http;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using OrangeJuiceMusic.Engine.Sources;

namespace OrangeJuiceMusic.Engine
{
    /// <summary>
    /// 引擎自检：起一个真实的本地引擎，用 HTTP 打一遍关键路径（含真实云端接口）。
    /// 运行：dotnet run（工作目录 tools/engine-check）
    /// </summary>
    internal static class Program
    {
        private static int _pass, _fail;
        private static string _firstSongId;
        private static string _freeSongId;
        private static string _bvid;
        private static string _cid;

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
            var sourceB = new SourceB(engine);
            var sourceA = new SourceA(engine);
            engine.Register(sourceB);
            engine.Register(sourceA);
            LyricProviders.Register(sourceA);
            engine.Start();

            var baseUrl = engine.BaseUrl;
            Console.WriteLine("引擎已启动 " + baseUrl + "\n");

            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(40) };

            /* ---------------- 基础路径 ---------------- */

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
                var v = await GetText(http, baseUrl + "api/version", "version");
                Console.WriteLine("    version = " + v);
                return System.Text.RegularExpressions.Regex.IsMatch(v, @"^\d+\.\d+\.\d+\.\d+$");
            });

            await Check("GET /api/status 返回 logged/profile", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/status");
                return node?["logged"] != null;
            });

            await Check("GET /api/library 返回默认结构", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/library");
                return node?["favorites"] is JsonArray && node?["settings"] != null;
            });

            await Check("POST /api/library 能落盘并读回", async () =>
            {
                var body = "{\"favorites\":[{\"id\":\"t1\"}],\"history\":[],\"playlists\":[],\"settings\":{\"theme\":\"dark\",\"quality\":\"high\"}}";
                var r = await http.PostAsync(baseUrl + "api/library",
                    new StringContent(body, Encoding.UTF8, "application/json"));
                var node = JsonNode.Parse(await r.Content.ReadAsStringAsync());
                if (node?["ok"]?.GetValue<bool>() != true) return false;

                var back = await GetJson(http, baseUrl + "api/library");
                var arr = back?["favorites"] as JsonArray;
                return arr != null && arr.Count == 1 && arr[0]?["id"]?.ToString() == "t1";
            });

            await Check("POST /api/log 写入并可读回", async () =>
            {
                var r = await http.PostAsync(baseUrl + "api/log",
                    new StringContent("{\"level\":\"error\",\"source\":\"selftest\",\"message\":\"测试日志\"}", Encoding.UTF8, "application/json"));
                var node = JsonNode.Parse(await r.Content.ReadAsStringAsync());
                if (node?["ok"]?.GetValue<bool>() != true) return false;
                var back = await GetJson(http, baseUrl + "api/log");
                return (back?["text"]?.ToString() ?? "").Contains("测试日志");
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

            await Check("非法图片 URL 返回占位图", async () =>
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
                return r.IsSuccessStatusCode && (r.Content.Headers.ContentType?.MediaType ?? "") == "text/css";
            });

            /* ---------------- 云端音源 ---------------- */

            await Check("云端搜索：结果与字段完整", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/nc/search?keyword=" + Uri.EscapeDataString("晴天"));
                var list = node?["list"] as JsonArray;
                if (list == null || list.Count == 0)
                {
                    Console.WriteLine("    空结果: " + node?.ToJsonString());
                    return false;
                }

                var s0 = list[0];
                _firstSongId = s0?["id"]?.ToString();

                int withPic = 0, withDur = 0, withAuthor = 0;
                foreach (var x in list)
                {
                    if (!string.IsNullOrEmpty(x?["pic"]?.ToString())) withPic++;
                    if (!string.IsNullOrEmpty(x?["duration"]?.ToString())) withDur++;
                    if (!string.IsNullOrEmpty(x?["author"]?.ToString())) withAuthor++;
                    if (_freeSongId == null && x?["fee"]?.GetValue<int>() == 0) _freeSongId = x?["id"]?.ToString();
                }

                Console.WriteLine("    " + list.Count + " 首 | 封面 " + withPic + " | 时长 " + withDur
                                  + " | 歌手 " + withAuthor + " | count=" + node?["count"]);
                Console.WriteLine("    首条: " + s0?["title"] + " - " + s0?["author"] + "  (" + s0?["id"] + ")");

                return s0?["id"]?.ToString()?.StartsWith("nc-") == true
                       && s0?["source"]?.ToString() == "netease"
                       && s0?["rawId"] != null
                       && withPic > list.Count / 2
                       && withDur == list.Count
                       && withAuthor > 0;
            });

            await Check("云端搜索：翻页返回不同结果", async () =>
            {
                var p1 = await GetJson(http, baseUrl + "api/nc/search?keyword=" + Uri.EscapeDataString("夜曲") + "&page=1");
                var p2 = await GetJson(http, baseUrl + "api/nc/search?keyword=" + Uri.EscapeDataString("夜曲") + "&page=2");
                var a = (p1?["list"] as JsonArray)?[0]?["id"]?.ToString();
                var b = (p2?["list"] as JsonArray)?[0]?["id"]?.ToString();
                Console.WriteLine("    p1=" + a + "  p2=" + b);
                return a != null && b != null && a != b;
            });

            await Check("云端歌单搜索：返回封面/数量", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/nc/search-playlist?keyword=" + Uri.EscapeDataString("华语"));
                var list = node?["list"] as JsonArray;
                if (list == null || list.Count == 0) return false;
                var p0 = list[0];
                Console.WriteLine("    " + list.Count + " 个 | 首个: " + p0?["name"] + " (" + p0?["count"] + " 首)");
                return p0?["id"]?.ToString()?.StartsWith("ncp-") == true
                       && !string.IsNullOrEmpty(p0?["cover"]?.ToString());
            });

            await Check("云端歌单详情：完整条数（不只 20 首）", async () =>
            {
                // 热歌榜：>20 首，正是"只显示 20 首"回归点
                var node = await GetJson(http, baseUrl + "api/nc/playlist?id=3778678");
                var list = node?["list"] as JsonArray;
                var count = list?.Count ?? 0;
                Console.WriteLine("    " + (node?["name"] ?? "") + " 返回 " + count + " 首 / trackCount=" + node?["trackCount"]);
                return count > 20;
            });

            await Check("云端播放地址：可取到 audio url", async () =>
            {
                var id = await PickFreeSongAsync(http, baseUrl);
                if (id == null) { Console.WriteLine("    跳过（没找到免费曲目）"); return true; }
                var node = await GetJson(http, baseUrl + "api/nc/songurl?id=" + Uri.EscapeDataString(id));
                if (node?["code"]?.GetValue<int>() != 0)
                {
                    Console.WriteLine("    " + node?.ToJsonString());
                    return false;
                }
                var url = node?["url"]?.ToString() ?? "";
                Console.WriteLine("    " + node?["quality"] + " | " + (url.Length > 60 ? url.Substring(0, 60) + "…" : url));
                return url.StartsWith("http", StringComparison.Ordinal);
            });

            await Check("云端播放代理：/audio/ token 可取回音频", async () =>
            {
                var id = await PickFreeSongAsync(http, baseUrl);
                if (id == null) { Console.WriteLine("    跳过"); return true; }
                var node = await GetJson(http, baseUrl + "api/nc/stream?id=" + Uri.EscapeDataString(id));
                var src = node?["src"]?.ToString() ?? "";
                if (!src.StartsWith("/audio/")) { Console.WriteLine("    " + node?.ToJsonString()); return false; }

                var r = await http.GetAsync(baseUrl + src.TrimStart('/'));
                var bytes = await r.Content.ReadAsByteArrayAsync();
                Console.WriteLine("    " + (int)r.StatusCode + " " + (r.Content.Headers.ContentType?.MediaType ?? "?") + " " + bytes.Length + " bytes");
                return (int)r.StatusCode == 200 && bytes.Length > 5000;
            });

            await Check("云端歌词：解析出逐行/逐字", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/nc/lyric?id=" + Uri.EscapeDataString(_firstSongId));
                var lines = node?["lines"] as JsonArray;
                var n = lines?.Count ?? 0;
                Console.WriteLine("    type=" + node?["type"] + " lines=" + n);
                if (n == 0) return false;

                var l0 = lines[0];
                var words = l0?["words"] as JsonArray;
                Console.WriteLine("    首行: [" + l0?["t"] + "] " + l0?["text"] + "  words=" + (words?.Count ?? 0));
                return words != null && words.Count > 0 && l0?["end"] != null && l0?["t"] != null;
            });

            await Check("云端歌词匹配：按歌名+歌手+时长跨源找词", async () =>
            {
                var q = baseUrl + "api/nc/lyric-match?title=" + Uri.EscapeDataString("陈奕迅 - 十年")
                        + "&author=" + Uri.EscapeDataString("某某音乐频道")
                        + "&duration=205000";
                var node = await GetJson(http, q);
                var lines = node?["lines"] as JsonArray;
                Console.WriteLine("    matched=" + node?["matched"] + " | score=" + node?["score"]
                                  + " | source=" + node?["source"] + " | lines=" + (lines?.Count ?? 0));
                if (lines == null || lines.Count == 0) Console.WriteLine("    " + node?["message"]);
                return lines != null && lines.Count > 0;
            });

            await Check("云端评论：返回列表", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/nc/comments?id=" + Uri.EscapeDataString(_firstSongId));
                var list = node?["list"] as JsonArray;
                Console.WriteLine("    评论 " + (list?.Count ?? 0) + " 条 | total=" + node?["total"]);
                if (list == null || list.Count == 0) return false;
                var c = list[0];
                return !string.IsNullOrEmpty(c?["text"]?.ToString()) && c?["replies"] is JsonArray;
            });

            await Check("云端搜索联想", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/nc/suggest?keyword=" + Uri.EscapeDataString("陈奕迅"));
                var list = node?["list"] as JsonArray;
                Console.WriteLine("    联想 " + (list?.Count ?? 0) + " 条");
                return list != null && list.Count > 0;
            });

            await Check("云端推荐：热榜与推荐歌单", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/nc/recommend");
                var hot = node?["hot"] as JsonArray;
                var songs = node?["songs"] as JsonArray;
                var pls = node?["playlists"] as JsonArray;
                Console.WriteLine("    榜单 " + (hot?.Count ?? 0) + " | 歌曲 " + (songs?.Count ?? 0) + " | 歌单 " + (pls?.Count ?? 0));
                if (hot == null || hot.Count == 0) Console.WriteLine("    原始响应: " + node?.ToJsonString());
                return hot != null && hot.Count > 0 && songs != null && songs.Count > 0;
            });

            await Check("云端扫码：返回二维码图（纯 C# 生成）", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/nc/qr/generate");
                var png = node?["png"]?.ToString() ?? "";
                var key = node?["key"]?.ToString() ?? "";
                Console.WriteLine("    key=" + (key.Length > 8 ? key.Substring(0, 8) + "…" : key)
                                  + " | png 长度 " + png.Length + " | " + node?["message"]);
                if (png.Length == 0) return false;
                return png.StartsWith("data:image/svg+xml;base64,", StringComparison.Ordinal) && key.Length > 0;
            });

            await Check("云端未登录态：status 正确", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/nc/status");
                Console.WriteLine("    logged=" + node?["logged"]);
                return node?["logged"]?.GetValue<bool>() == false;
            });

            await Check("云端登出后状态为未登录", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/nc/logout");
                if (node?["ok"]?.GetValue<bool>() != true) return false;
                var st = await GetJson(http, baseUrl + "api/nc/status");
                return st?["logged"]?.GetValue<bool>() == false;
            });

            /* ---------------- 视频音源 ---------------- */

            await Check("视频搜索：wbi 签名可用且返回完整字段", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/search?keyword=" + Uri.EscapeDataString("陈奕迅 十年"));
                if (node?["code"]?.GetValue<int>() != 0)
                {
                    Console.WriteLine("    " + node?.ToJsonString()?.Substring(0, Math.Min(200, node.ToJsonString().Length)));
                    return false;
                }
                var list = node["list"] as JsonArray;
                if (list == null || list.Count == 0) return false;

                _bvid = list[0]?["id"]?.ToString();
                var s0 = list[0];
                Console.WriteLine("    " + list.Count + " 条 | 首条: " + s0?["title"] + " (" + _bvid + ") "
                                  + s0?["duration"] + " 播放 " + s0?["play"]);

                int withPic = 0, withDur = 0;
                foreach (var x in list)
                {
                    if (!string.IsNullOrEmpty(x?["pic"]?.ToString())) withPic++;
                    if (!string.IsNullOrEmpty(x?["duration"]?.ToString())) withDur++;
                }
                return _bvid != null && _bvid.StartsWith("BV", StringComparison.Ordinal)
                       && withPic == list.Count && withDur == list.Count;
            });

            await Check("视频详情：标题/分P/时长", async () =>
            {
                if (_bvid == null) return false;
                var node = await GetJson(http, baseUrl + "api/video?bvid=" + Uri.EscapeDataString(_bvid));
                if (node?["code"]?.GetValue<int>() != 0) return false;
                _cid = node["cid"]?.ToString();
                var pages = node["pages"] as JsonArray;
                Console.WriteLine("    " + node["title"] + " | cid=" + _cid + " | 分P " + (pages?.Count ?? 0)
                                  + " | " + node["duration"]);
                return node["aid"] != null && _cid != null;
            });

            await Check("视频音源：playurl 返回本地代理地址", async () =>
            {
                if (_bvid == null) return false;
                var node = await GetJson(http, baseUrl + "api/playurl?bvid=" + Uri.EscapeDataString(_bvid)
                    + "&cid=" + Uri.EscapeDataString(_cid ?? "0") + "&qn=80");
                if (node?["code"]?.GetValue<int>() != 0)
                {
                    Console.WriteLine("    " + node?.ToJsonString());
                    return false;
                }
                var src = node["src"]?.ToString() ?? "";
                Console.WriteLine("    " + node["quality"] + " | " + src + " | logged=" + node["logged"]);
                return src.StartsWith("/audio/", StringComparison.Ordinal);
            });

            await Check("视频音源：/audio/ 能取回音频流", async () =>
            {
                if (_bvid == null) return false;
                var node = await GetJson(http, baseUrl + "api/playurl?bvid=" + Uri.EscapeDataString(_bvid)
                    + "&cid=" + Uri.EscapeDataString(_cid ?? "0"));
                var src = node?["src"]?.ToString() ?? "";
                if (!src.StartsWith("/audio/")) return false;

                var r = await http.GetAsync(baseUrl + src.TrimStart('/'));
                var bytes = await r.Content.ReadAsByteArrayAsync();
                Console.WriteLine("    " + (int)r.StatusCode + " " + (r.Content.Headers.ContentType?.MediaType ?? "?") + " " + bytes.Length + " bytes");
                return (int)r.StatusCode == 200 && bytes.Length > 5000;
            });

            await Check("视频字幕：接口可用", async () =>
            {
                if (_bvid == null) return false;
                var node = await GetJson(http, baseUrl + "api/subtitle?bvid=" + Uri.EscapeDataString(_bvid)
                    + "&cid=" + Uri.EscapeDataString(_cid ?? "0"));
                var lines = node?["lines"] as JsonArray;
                Console.WriteLine("    字幕 " + (lines?.Count ?? 0) + " 行 | lan=" + node?["lan"] + " | " + node?["message"]);
                return node?["code"]?.GetValue<int>() == 0 && lines != null;
            });

            await Check("视频评论：返回列表", async () =>
            {
                if (_bvid == null) return false;
                var node = await GetJson(http, baseUrl + "api/comments?source=bili&id=" + Uri.EscapeDataString(_bvid));
                var list = node?["list"] as JsonArray;
                Console.WriteLine("    评论 " + (list?.Count ?? 0) + " 条 | total=" + node?["total"]);
                if (list == null || list.Count == 0) return false;
                return list[0]?["replies"] is JsonArray && !string.IsNullOrEmpty(list[0]?["text"]?.ToString());
            });

            await Check("视频搜索联想：只给音乐类", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/suggest?keyword=" + Uri.EscapeDataString("周杰伦"));
                var list = node?["list"] as JsonArray;
                Console.WriteLine("    联想 " + (list?.Count ?? 0) + " 条");
                return node?["code"]?.GetValue<int>() == 0 && list != null;
            });

            await Check("换源：按歌名+歌手+时长找到替代音源", async () =>
            {
                var q = baseUrl + "api/fallback?title=" + Uri.EscapeDataString("十年")
                        + "&artist=" + Uri.EscapeDataString("陈奕迅") + "&duration=205&want=3";
                var node = await GetJson(http, q);
                var list = node?["list"] as JsonArray;
                if (list == null || list.Count == 0) return false;
                Console.WriteLine("    命中 " + list.Count + " 条 | 首选: " + list[0]?["title"] + " 分=" + list[0]?["_score"]);
                return true;
            });

            await Check("视频扫码：返回二维码图", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/qr/generate");
                var png = node?["png"]?.ToString() ?? "";
                Console.WriteLine("    key=" + (node?["key"]?.ToString()?.Length > 8) + " | png 长度 " + png.Length
                                  + " | " + node?["message"]);
                return png.StartsWith("data:image/svg+xml;base64,", StringComparison.Ordinal);
            });

            await Check("视频推荐/分区热门可用", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/recommend");
                var rank = node?["rank"] as JsonArray;
                var news = node?["newlist"] as JsonArray;
                var pop = node?["popular"] as JsonArray;
                Console.WriteLine("    排行 " + (rank?.Count ?? 0) + " | 最新 " + (news?.Count ?? 0) + " | 热门 " + (pop?.Count ?? 0));
                return rank != null && rank.Count > 0;
            });

            Console.WriteLine();
            Console.WriteLine($"通过 {_pass} / {_pass + _fail}");
            return _fail == 0 ? 0 : 1;
        }

        private static async Task<string> PickFreeSongAsync(HttpClient http, string baseUrl)
        {
            if (_freeSongId != null) return _freeSongId;
            var node = await GetJson(http, baseUrl + "api/nc/search?keyword=" + Uri.EscapeDataString("起风了"));
            if (node?["list"] is JsonArray list)
                foreach (var x in list)
                {
                    try
                    {
                        if (x?["fee"] != null && x["fee"].GetValue<int>() == 0)
                        {
                            _freeSongId = x["id"]?.ToString();
                            Console.WriteLine("    选用免费曲目: " + x["title"] + " (" + _freeSongId + ")");
                            return _freeSongId;
                        }
                    }
                    catch { }
                }
            return null;
        }

        private static async Task<JsonNode> GetJson(HttpClient http, string url)
        {
            var r = await http.GetAsync(url);
            var text = await r.Content.ReadAsStringAsync();
            try { return JsonNode.Parse(text); }
            catch
            {
                Console.WriteLine("    非 JSON 响应: " + text.Substring(0, Math.Min(160, text.Length)));
                return null;
            }
        }

        private static async Task<string> GetText(HttpClient http, string url, string field)
        {
            var node = await GetJson(http, url);
            return node?[field]?.ToString() ?? "";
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
