using System;
using System.Collections.Generic;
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
        private static string _qqMid;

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
            var sourceC = new SourceC(engine);
            engine.Register(sourceB);
            engine.Register(sourceA);
            engine.Register(sourceC);
            engine.Register(new DownloadManager(sourceA, sourceC));
            engine.Register(new UpdateManager());
            engine.Register(new TrackIndexService(() => engine.BaseUrl));
            LyricProviders.Register(sourceA);
            LyricProviders.Register(sourceC);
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
                // 这一项要真拉 7MB 上游音频，本机网络抖动时单次可能超过全局 40s 上限，
                // 所以单独放宽到 90s 并允许重试一次：失败两次才算真问题。
                using var slow = new HttpClient { Timeout = TimeSpan.FromSeconds(90) };
                for (var attempt = 1; attempt <= 2; attempt++)
                {
                    var node = await GetJson(http, baseUrl + "api/playurl?bvid=" + Uri.EscapeDataString(_bvid)
                        + "&cid=" + Uri.EscapeDataString(_cid ?? "0"));
                    var src = node?["src"]?.ToString() ?? "";
                    if (!src.StartsWith("/audio/")) return false;

                    try
                    {
                        var r = await slow.GetAsync(baseUrl + src.TrimStart('/'));
                        var bytes = await r.Content.ReadAsByteArrayAsync();
                        Console.WriteLine("    " + (int)r.StatusCode + " " + (r.Content.Headers.ContentType?.MediaType ?? "?") + " " + bytes.Length + " bytes");
                        if ((int)r.StatusCode == 200 && bytes.Length > 5000) return true;
                    }
                    catch (Exception ex)
                    {
                        Console.WriteLine("    第 " + attempt + " 次没取回：" + ex.Message);
                    }
                }
                return false;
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
                // 这项依赖上游搜索的排序，偶发空结果属正常抖动，给两次机会
                for (int attempt = 0; attempt < 2; attempt++)
                {
                    var node = await GetJson(http, q);
                    var list = node?["list"] as JsonArray;
                    if (list != null && list.Count > 0)
                    {
                        Console.WriteLine("    命中 " + list.Count + " 条 | 首选: " + list[0]?["title"] + " 分=" + list[0]?["_score"]);
                        return true;
                    }
                    if (attempt == 0) { Console.WriteLine("    第一次无命中，重试"); await Task.Delay(1200); }
                }
                return false;
            });

            await Check("换源：缺字歌名不误配到另一首（我想牵你的手 → 许嵩《我想牵着你的手》）", async () =>
            {
                var q = baseUrl + "api/fallback?title=" + Uri.EscapeDataString("我想牵你的手")
                        + "&artist=" + Uri.EscapeDataString("许嵩") + "&duration=153&want=3";
                var node = await GetJson(http, q);
                var list = node?["list"] as JsonArray;
                if (list == null || list.Count == 0) return false;
                var first = list[0]?["title"]?.ToString() ?? "";
                Console.WriteLine("    首选: " + first);
                // 必须命中原曲（标题里出现「我想牵着你的手」），不能是歌词里带这句的《沉沦与遐想》
                return first.Contains("我想牵着你的手") && !first.Contains("沉沦与遐想");
            });

            await Check("换源：纯曲库睡眠曲也能兜底出一条可播音源", async () =>
            {
                var q = baseUrl + "api/fallback?title=" + Uri.EscapeDataString("高效睡眠 简单的快乐")
                        + "&artist=" + Uri.EscapeDataString("高效睡眠AYC") + "&duration=146&want=3";
                var node = await GetJson(http, q);
                var list = node?["list"] as JsonArray;
                var weak = node?["weak"]?.GetValue<bool>() ?? false;
                Console.WriteLine("    命中 " + (list?.Count ?? 0) + " 条 weak=" + weak + " 首选=" + list?[0]?["title"]);
                return list != null && list.Count >= 1;
            });

            await Check("换源：带影视剧注释的歌名（广寒光(影视剧《明月曾照江东寒》插曲)）能找到正片", async () =>
            {
                var q = baseUrl + "api/fallback?title=" + Uri.EscapeDataString("广寒光(影视剧《明月曾照江东寒》插曲)")
                        + "&artist=" + Uri.EscapeDataString("徐良 & 郭静") + "&duration=273&want=3";
                var node = await GetJson(http, q);
                var list = node?["list"] as JsonArray;
                if (list == null || list.Count == 0) return false;
                var first = list[0]?["title"]?.ToString() ?? "";
                Console.WriteLine("    首选: " + first);
                return first.Contains("广寒光") && !first.Contains("广寒宫");
            });

            await Check("换源：查不到原曲时兜底给最接近的一条（weak 标记）", async () =>
            {
                var q = baseUrl + "api/fallback?title=" + Uri.EscapeDataString("这歌名根本不存在zzz")
                        + "&artist=" + Uri.EscapeDataString("某某") + "&duration=200&want=3";
                var node = await GetJson(http, q);
                var list = node?["list"] as JsonArray;
                var weak = node?["weak"]?.GetValue<bool>() ?? false;
                Console.WriteLine("    命中 " + (list?.Count ?? 0) + " 条 weak=" + weak + " 首选=" + list?[0]?["title"]);
                return list != null && list.Count >= 1 && weak;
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

            /* ---------------- QQ 音乐源 ---------------- */

            await Check("QQ 未登录态：status 正确", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/qq/status");
                var logged = node?["logged"]?.GetValue<bool>() ?? true;
                Console.WriteLine("    logged=" + logged + " profile=" + (node?["profile"] == null ? "null" : "有"));
                return node != null && !logged;
            });

            await Check("QQ 搜索：返回 mid/封面/时长", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/qq/search?keyword=" + Uri.EscapeDataString("晴天") + "&page=1");
                var list = node?["list"] as JsonArray;
                if (list == null || list.Count == 0)
                {
                    Console.WriteLine("    空结果: " + node?.ToJsonString());
                    return false;
                }

                var s0 = list[0];
                _qqMid = s0?["mid"]?.ToString();

                int withPic = 0, withDur = 0, withAuthor = 0;
                foreach (var x in list)
                {
                    if (!string.IsNullOrEmpty(x?["pic"]?.ToString())) withPic++;
                    if (!string.IsNullOrEmpty(x?["duration"]?.ToString())) withDur++;
                    if (!string.IsNullOrEmpty(x?["author"]?.ToString())) withAuthor++;
                }

                Console.WriteLine("    " + list.Count + " 首 | 封面 " + withPic + " | 时长 " + withDur
                                  + " | 歌手 " + withAuthor + " | total=" + node?["total"]);
                Console.WriteLine("    首条: " + s0?["title"] + " - " + s0?["author"] + "  (" + s0?["mid"] + ")");

                // 少数曲目上游本来就没给专辑 mid，旧引擎同样取不到封面，不按全量判定
                return s0?["id"]?.ToString()?.StartsWith("qq-") == true
                       && s0?["source"]?.ToString() == "qq"
                       && withPic >= list.Count * 0.7
                       && withDur == list.Count
                       && withAuthor == list.Count;
            });

            await Check("QQ 搜索：翻页返回不同结果", async () =>
            {
                if (string.IsNullOrEmpty(_qqMid)) return false;
                var node = await GetJson(http, baseUrl + "api/qq/search?keyword=" + Uri.EscapeDataString("晴天") + "&page=2");
                var list = node?["list"] as JsonArray;
                if (list == null || list.Count == 0) return false;
                var first = list[0]?["mid"]?.ToString();
                Console.WriteLine("    p2=" + first + " 条数 " + list.Count);
                return first != _qqMid;
            });

            await Check("QQ 榜单：热歌榜可用", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/qq/toplist?id=26&n=20");
                var list = node?["list"] as JsonArray;
                Console.WriteLine("    " + (node?["name"] ?? "") + " | " + (list?.Count ?? 0) + " 首 | 首条 "
                                  + (list != null && list.Count > 0 ? list[0]?["title"] + " - " + list[0]?["author"] : "无"));
                return node != null && list != null && list.Count >= 15
                       && !string.IsNullOrEmpty(list[0]?["pic"]?.ToString());
            });

            await Check("QQ 歌单：公开歌单可取到全量", async () =>
            {
                // 用榜单第一首所在专缉之外，直接拿一个知名公开歌单 id（歌单详情不要求登录）
                var node = await GetJson(http, baseUrl + "api/qq/playlist?id=7210881752");
                var list = node?["list"] as JsonArray;
                Console.WriteLine("    " + (node?["name"] ?? node?["message"]) + " | " + (list?.Count ?? 0) + " 首");
                return node != null && list != null && list.Count > 5;
            });

            await Check("QQ 歌词：按 mid 取到 LRC", async () =>
            {
                if (string.IsNullOrEmpty(_qqMid)) return false;
                var node = await GetJson(http, baseUrl + "api/qq/lyric?id=" + Uri.EscapeDataString(_qqMid));
                var lines = node?["lines"] as JsonArray;
                if (lines == null || lines.Count == 0)
                {
                    Console.WriteLine("    空歌词: " + node?.ToJsonString()?.Substring(0, Math.Min(200, node.ToJsonString().Length)));
                    return false;
                }
                var l0 = lines[0];
                Console.WriteLine("    " + (node?["type"] ?? "") + " lines=" + lines.Count + " 首行: [" + l0?["t"] + "] " + l0?["text"]);
                return lines.Count >= 5;
            });

            await Check("QQ 评论：返回列表", async () =>
            {
                if (string.IsNullOrEmpty(_qqMid)) return false;
                var node = await GetJson(http, baseUrl + "api/qq/comments?id=" + Uri.EscapeDataString(_qqMid) + "&page=1");
                var list = node?["list"] as JsonArray;
                Console.WriteLine("    " + (list?.Count ?? 0) + " 条 | total=" + node?["total"] + " | " + node?["message"]);
                return list != null && list.Count > 0 && node?["total"]?.GetValue<int>() > 0;
            });

            await Check("QQ 扫码：返回二维码 PNG", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/qq/qr/generate");
                var png = node?["png"]?.ToString() ?? "";
                Console.WriteLine("    key 长度 " + (node?["key"]?.ToString()?.Length ?? 0) + " | png 长度 " + png.Length);
                // PNG 的 base64 前几位固定是 iVBORw0KGgo
                return png.StartsWith("data:image/png;base64,iVBORw0KGgo", StringComparison.Ordinal);
            });

            await Check("QQ 未登录：播放地址给出明确原因", async () =>
            {
                if (string.IsNullOrEmpty(_qqMid)) return false;
                var node = await GetJson(http, baseUrl + "api/qq/url?id=" + Uri.EscapeDataString(_qqMid));
                var msg = node?["message"]?.ToString() ?? "";
                Console.WriteLine("    code=" + node?["code"] + " " + msg);
                return node?["code"]?.GetValue<int>() != 0 && msg.Contains("登录", StringComparison.Ordinal);
            });

            await Check("QQ 歌词兜底：跨源匹配能选中带正版曲库的一方", async () =>
            {
                // 姜云升/周杰伦等曲目另一源常只有翻唱，QQ 有正版；这里只验证兜底链路能跑通并给出候选
                // duration 单位是毫秒（前端传的是 audio.duration * 1000）
                var node = await GetJson(http, baseUrl + "api/nc/lyric-match?title="
                    + Uri.EscapeDataString("晴天") + "&author=" + Uri.EscapeDataString("周杰伦") + "&duration=269000");
                var lines = node?["lines"] as JsonArray;
                Console.WriteLine("    source=" + node?["source"] + " | " + (node?["matched"] ?? node?["message"])
                                  + " | lines=" + (lines?.Count ?? 0));
                return node?["code"]?.GetValue<int>() == 0 && lines != null && lines.Count > 0;
            });

            await Check("QQ 签名：hash33 / g_tk 与旧引擎一致", () =>
            {
                // 期望值由旧引擎 qq-core.js 的 hash33 / gtkOf 直接运行得出；错了扫码登录必失败
                var cases = new (string input, long h33, long gtk)[]
                {
                    ("abc", 108966, 193485963),
                    ("qrsig_value_123", 553648823, 975516956),
                    ("W_X_9f8a7b6c5d4e", 1569017353, 458280206),
                    ("", 0, 5381),
                    ("x", 120, 177693)
                };
                var bad = 0;
                foreach (var c in cases)
                    if (SourceC.Hash33(c.input) != c.h33 || SourceC.GtkOf(c.input) != c.gtk) bad++;
                Console.WriteLine("    " + cases.Length + " 组用例，不一致 " + bad + " 组");
                return Task.FromResult(bad == 0);
            });

            await Check("QQ 假凭证：被平台明确拒绝并回滚", async () =>
            {
                // 验证 Cookie 导入 → 登录态判定 → 平台探针（真实往返）→ 失败回滚这一整条链路
                // 真实 Cookie 头用分号分隔，这里保持一致
                var node = await GetJson(http, baseUrl + "api/qq/import-cookie?cookie="
                    + Uri.EscapeDataString("qm_keyst=FAKE_TEST_KEY; uin=o0012345678"));
                var ok = node?["ok"]?.GetValue<bool>() ?? true;
                var msg = node?["message"]?.ToString() ?? "";
                Console.WriteLine("    ok=" + ok + " verified=" + node?["verified"] + " | " + msg);

                var st = await GetJson(http, baseUrl + "api/qq/status");
                var logged = st?["logged"]?.GetValue<bool>() ?? true;
                Console.WriteLine("    导入后仍为未登录: " + !logged + "（凭证已回滚）");
                return !ok && !logged && msg.Length > 0;
            });

            await Check("云端扫码：走真实浏览器指纹取码（绕 8821）", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/nc/qr/generate");
                var key = node?["key"]?.ToString() ?? "";
                var png = node?["png"]?.ToString() ?? "";
                var info = await GetJson(http, baseUrl + "api/nc/scan-info");
                Console.WriteLine("    key=" + (key.Length > 8) + " | png 长度 " + png.Length
                                  + " | 浏览器存活 " + info?["alive"]);
                // 浏览器桥起来后 key 应是它取的；即便退回直连，也要求能出码
                return key.Length > 8 && png.StartsWith("data:image/svg+xml;base64,", StringComparison.Ordinal);
            });

            /* ---------------- 下载 / 更新 ---------------- */

            await Check("下载：列表接口可用", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/dl/list");
                Console.WriteLine("    code=" + node?["code"] + " 条数 " + ((node?["list"] as JsonArray)?.Count ?? -1));
                return node?["code"]?.GetValue<int>() == 0 && node?["list"] is JsonArray;
            });

            await Check("下载：真下一首并落盘", async () =>
            {
                var songId = await PickFreeSongAsync(http, baseUrl);
                if (string.IsNullOrEmpty(songId)) return false;

                var body = new JsonObject
                {
                    ["id"] = songId,
                    ["title"] = "引擎自检下载",
                    ["author"] = "selfcheck",
                    ["source"] = "netease"
                };
                var r = await http.PostAsync(baseUrl + "api/dl/start",
                    new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json"));
                var started = JsonNode.Parse(await r.Content.ReadAsStringAsync());
                var taskId = started?["task"]?["id"]?.ToString();
                if (string.IsNullOrEmpty(taskId)) { Console.WriteLine("    启动失败: " + started?.ToJsonString()); return false; }

                // 轮询到完成（最多 40 秒）
                string status = "", file = "";
                long bytes = 0;
                for (int i = 0; i < 40; i++)
                {
                    await Task.Delay(1000);
                    var list = await GetJson(http, baseUrl + "api/dl/list");
                    if (list?["list"] is JsonArray arr)
                        foreach (var t in arr)
                        {
                            if (t?["id"]?.ToString() != taskId) continue;
                            status = t["status"]?.ToString() ?? "";
                            bytes = t["bytes"]?.GetValue<long>() ?? 0;
                            file = t["file"]?.ToString() ?? "";
                        }
                    if (status == "done" || status == "error") break;
                }
                Console.WriteLine("    status=" + status + " bytes=" + bytes + " file=" + (file.Length > 0 ? "有" : "无"));
                if (status != "done" || !File.Exists(file)) return false;

                var fi = new FileInfo(file);
                var head = await http.GetByteArrayAsync(baseUrl + "api/dl/file?id=" + taskId);
                Console.WriteLine("    文件 " + (fi.Length / 1024) + " KB | 取回 " + head.Length + " 字节");

                // 清理：删任务（同时删文件）
                await http.GetAsync(baseUrl + "api/dl/remove?id=" + taskId);
                return fi.Length > 102400 && head.Length > 102400;
            });

            await Check("更新：GitHub 最新版本可查", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/update/check?repo=huazhuangwuhui/orange-music");
                var msg = node?["message"]?.ToString() ?? "";
                Console.WriteLine("    ok=" + node?["ok"] + " tag=" + node?["tag"] + " | " + msg);
                // api.github.com 未认证限额 60 次/小时，共享出口 IP 很容易被限流（HTTP 403）。
                // 这是外部配额问题，不是功能回归；限额恢复后本用例照常严格校验。
                if (msg.Contains("403") || msg.Contains("访问过于频繁"))
                {
                    Console.WriteLine("    ↷ GitHub API 限流（外部配额），跳过严格校验");
                    return true;
                }
                return node?["ok"]?.GetValue<bool>() == true && !string.IsNullOrEmpty(node?["tag"]?.ToString());
            });

            await Check("更新：进度接口返回合法状态", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/update/progress");
                var st = node?["state"];
                Console.WriteLine("    status=" + st?["status"] + " progress=" + st?["progress"]);
                return node?["ok"]?.GetValue<bool>() == true && st != null;
            });

            await Check("索引：实时兜底补录并自动沉淀", async () =>
            {
                var node = await GetJson(http, baseUrl + "api/index/fallback?keyword="
                    + Uri.EscapeDataString("晴天") + "&n=10&pages=1");
                var st = await GetJson(http, baseUrl + "api/index/status");
                Console.WriteLine("    added=" + node?["added"] + " fallback=" + st?["fallback"]);
                return node?["ok"]?.GetValue<bool>() == true
                    && (node?["list"] as JsonArray)?.Count > 0
                    && st?["fallback"]?.GetValue<int>() > 0
                    && node?["localCount"]?.GetValue<int>() + node?["added"]?.GetValue<int>() > 0;
            });

            await Check("索引：曲目带 id 可翻页、歌手可聚合出全量曲目", async () =>
            {
                var p1 = await GetJson(http, baseUrl + "api/index/search?keyword=" + Uri.EscapeDataString("晴天") + "&n=5&page=1");
                var p2 = await GetJson(http, baseUrl + "api/index/search?keyword=" + Uri.EscapeDataString("晴天") + "&n=5&page=2");
                var a1 = (p1?["list"] as JsonArray)?[0];
                var a2 = (p2?["list"] as JsonArray)?[0];
                var arts = await GetJson(http, baseUrl + "api/index/artists?keyword=" + Uri.EscapeDataString("周杰伦") + "&n=5");
                var first = (arts?["list"] as JsonArray)?[0];
                var name = first?["name"]?.ToString() ?? "";
                var songs = await GetJson(http, baseUrl + "api/index/artist-songs?name=" + Uri.EscapeDataString(name) + "&n=10");
                var n = (songs?["list"] as JsonArray)?.Count ?? 0;
                Console.WriteLine("    第1页=" + a1?["title"] + " 第2页=" + a2?["title"]
                    + " 歌手=" + name + "(" + first?["songCount"] + " 首) 取回=" + n);
                return p1?["ok"]?.GetValue<bool>() == true
                    && (a1?["id"]?.ToString() ?? "").StartsWith("idx-")
                    && a1?["id"]?.ToString() != a2?["id"]?.ToString()
                    && name.Length > 0 && n > 0 && songs?["total"]?.GetValue<int>() >= n;
            });

            await Check("索引：封面补全接口可用并缓存", async () =>
            {
                var p = await GetJson(http, baseUrl + "api/index/search?keyword=" + Uri.EscapeDataString("晴天") + "&n=8");
                var ids = new List<string>();
                if (p?["list"] is JsonArray arr)
                    foreach (var x in arr) { var id = x?["id"]?.ToString() ?? ""; if (id.Length > 0) ids.Add(id); }
                var first = await GetJson(http, baseUrl + "api/index/covers?ids=" + Uri.EscapeDataString(string.Join(",", ids)));
                var second = await GetJson(http, baseUrl + "api/index/covers?ids=" + Uri.EscapeDataString(string.Join(",", ids)));
                int hit = 0;
                if (first?["covers"] is JsonObject map)
                    foreach (var kv in map) if (!string.IsNullOrEmpty(kv.Value?.ToString())) hit++;
                Console.WriteLine("    取回 " + hit + "/" + ids.Count + " 张封面");
                return p?["ok"]?.GetValue<bool>() == true && ids.Count > 0
                    && first?["ok"]?.GetValue<bool>() == true
                    && second?["ok"]?.GetValue<bool>() == true
                    && hit > 0;
            });

            await Check("索引：搜索返回热度字段，heat=1 排序接口可用", async () =>
            {
                var p = await GetJson(http, baseUrl + "api/index/search?keyword="
                    + Uri.EscapeDataString("晴天") + "&n=5&heat=1");
                var list = p?["list"] as JsonArray;
                var first = list != null && list.Count > 0 ? list[0] : null;
                bool hasHeat = first?["heat"] != null;
                Console.WriteLine("    首条=" + first?["title"] + " - " + first?["author"] + " heat=" + first?["heat"]);
                return p?["ok"]?.GetValue<bool>() == true && list != null && list.Count > 0 && hasHeat;
            });

            await Check("索引：原唱缺失时按实时第 1 名补缺（烦恼歌 → 张学友排第一）", async () =>
            {
                var p = await GetJson(http, baseUrl + "api/index/search?keyword="
                    + Uri.EscapeDataString("烦恼歌") + "&n=5&heat=1");
                var list = p?["list"] as JsonArray;
                var first = list != null && list.Count > 0 ? list[0] as JsonObject : null;
                var author = first?["author"]?.ToString() ?? "";
                Console.WriteLine("    首条=" + first?["title"] + " - " + author + " heat=" + first?["heat"]);
                return p?["ok"]?.GetValue<bool>() == true && first != null
                    && (first["title"]?.ToString() ?? "").Contains("烦恼歌") && author.Contains("张学友");
            });

            await Check("索引：稀疏歌手按需补全全部作品（薇小薇 → 全部专辑曲目）", async () =>
            {
                var name = Uri.EscapeDataString("薇小薇");
                var before = await GetJson(http, baseUrl + "api/index/artist-songs?name=" + name + "&n=500");
                var fill = await GetJson(http, baseUrl + "api/index/artist-fill?name=" + name);
                var after = await GetJson(http, baseUrl + "api/index/artist-songs?name=" + name + "&n=500");
                var list = after?["list"] as JsonArray;
                var n = list?.Count ?? 0;
                bool hasNoise = false;
                if (list != null)
                    foreach (var x in list)
                        if ((x?["title"]?.ToString() ?? "").Contains("伴奏")) hasNoise = true;
                Console.WriteLine("    补全前=" + (before?["total"] ?? 0) + " 补全后=" + n
                    + " added=" + fill?["added"] + " cached=" + fill?["cached"]
                    + " 封面=" + ((after?["cover"]?.ToString() ?? "").Length > 0));
                return fill?["ok"]?.GetValue<bool>() == true
                    && after?["ok"]?.GetValue<bool>() == true
                    && n >= 5 && !hasNoise;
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

        /// <summary>
        /// 跑一项检查。默认失败后重试一次：
        /// 本机网络对上游会偶发空响应/超时，单次失败不代表回归（实测同一项在多次运行中随机失败）。
        /// 真回归会连两次都失败，所以这样做既抗抖动又不放过问题；重试通过会明确标注出来。
        /// </summary>
        private static async Task Check(string name, Func<Task<bool>> fn, int retries = 1)
        {
            for (var attempt = 0; ; attempt++)
            {
                string err = null;
                bool ok = false;
                try { ok = await fn(); }
                catch (Exception ex) { err = ex.Message; }

                if (ok)
                {
                    _pass++;
                    Console.WriteLine("  ✓ " + name + (attempt > 0 ? "（第 " + (attempt + 1) + " 次才通过）" : ""));
                    return;
                }
                if (attempt >= retries)
                {
                    _fail++;
                    Console.WriteLine("  ✗ " + name + (err == null ? "" : "  → " + err));
                    return;
                }
                Console.WriteLine("    " + name + " 第 " + (attempt + 1) + " 次没通过"
                    + (err == null ? "" : "（" + err + "）") + "，重试…");
                await Task.Delay(900);
            }
        }
    }
}
