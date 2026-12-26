using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace OrangeJuiceMusic.Engine.Sources
{
    /// <summary>
    /// 视频音源 B —— 与旧引擎 bili-core.js 行为对应。
    /// 路由是通用路径（/api/search、/api/playurl、/api/video …），前端不区分源。
    /// </summary>
    internal sealed class SourceB : ICzSource, ICzStatusProvider
    {
        private const string Api = "https://api.bilibili.com";
        private const string Passport = "https://passport.bilibili.com";
        private const string Referer = "https://www.bilibili.com/";

        /// <summary>wbi 签名用的固定重排表（对方算法要求，顺序不能改）</summary>
        private static readonly int[] MixinOrder =
        {
            46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39,
            12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63,
            57, 62, 11, 36, 20, 34, 44, 52
        };

        private static readonly Dictionary<int, string> QnName = new()
        {
            [112] = "1080P+", [80] = "1080P", [74] = "720P60", [64] = "720P", [32] = "480P", [16] = "360P"
        };

        private static readonly Regex MusicTname = new(
            "音乐|MV|翻唱|演奏|VOCALOID|电音|说唱|原创|轻音乐|古风|伴奏|纯音乐|合唱|器乐|民乐|爵士|DJ",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex NonMusicTname = new(
            "鬼畜|游戏|生活|影视|电影|电视剧|纪录片|知识|科技|数码|美食|动物|时尚|舞蹈|资讯|娱乐|搞笑|体育|汽车|绘画|手工|三农|健身|户外|萌宠|亲子|情感|财经|职场|摄影|设计|学习|公开课|演讲|访谈|新闻",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex NonMusicTitle = new(
            "(直播|录播|回放|解说|reaction|反应|采访|花絮|vlog|教程|教学|指法|谱子|一小时|1小时|小时循环|助眠|白噪音|电台|播客|相声|有声书|广播剧|电影|电视剧|预告|混剪|鬼畜|游戏|搞笑|挑战|开箱|纪录片|盘点|榜单|排行榜|合集向|合集|合辑|搬运|字幕组|一口气|带你听|听完|串烧|精选|年度|洗脑|背景视频|素材|无水印|可商用|翻跳|舞蹈|MV首发预告|全镜头|切片|穿搭|排名|已确定|到底是|为什么|怎么|如何|解析|科普|乐理|教学向|访谈|彩排|后台|日常记录|纯享|后台播放)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex MusicHint = new(
            "(MV|官方|无损|音质|HiRes|HIFI|4K|1080P|60帧|动态歌词|歌词版|歌词|纯音乐|钢琴|吉他|翻唱|live|现场|单曲|专辑|原曲|完整版|高音质)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex FallbackBlock = new(
            "(鼓谱|谱子|曲谱|简谱|吉他谱|钢琴谱|教学|教程|指法|乐理|和弦|扒带|伴奏制作|remix教学|剪辑教程|调音|混音教程|翻跳|舞蹈|挑战|盘点|排行|榜单|TOP\\s*\\d|十大|合集|合辑|串烧|一小时|1小时|小时循环|纯享|切片|片段合集|鬼畜|搞笑|解说|reaction|直播|录播|回放|相声|有声书|广播剧|播客|电台|助眠|白噪音|素材|无水印|可商用|背景视频)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);


        private readonly CloudHttp _http;
        private readonly CzEngine _engine;
        // 真浏览器登录（与网易云/QQ 同一套兜底）：可见 Edge 窗口里在 bilibili.com 登录后取回 cookie
        private readonly BrowserBridge _bridge = new();

        private string _wbiKey;
        private long _wbiAt;
        private string _buvid3 = "";
        private string _buvid4 = "";
        private JsonNode _profile;
        private readonly object _lock = new();

        private sealed class QrState
        {
            public string Key = "";
            public long At;
        }

        private QrState _qr;

        private sealed class RadioCache
        {
            public long At;
            public JsonArray List = new();
            public int Total;
            public int Filtered;
        }

        private RadioCache _radio = new();

        public string SourceId => "bili";

        public string StatusKey => "bili";

        public SourceB(CzEngine engine)
        {
            _engine = engine;
            // 沿用旧文件名，升级后登录态不用重来
            _http = new CloudHttp(System.IO.Path.Combine(CzPaths.DataDir, "cookies.json"), Referer);
        }

        /* ================= 路由 ================= */

        public async Task<bool> HandleAsync(CzRequest req, string p, CzResponse res)
        {
            if (p == "/api/comments")
            {
                var src = (req.Q("source") ?? "bili").ToLowerInvariant();
                if (src == "nc" || src == "netease" || src == "qq") return false;
                res.SetJson(await CommentsAsync(req.Q("id"), req.QInt("page", 1)));
                return true;
            }

            switch (p)
            {
                case "/api/search":
                    res.SetJson(await SearchAsync(req.Q("keyword") ?? "", req.QInt("page", 1), req.QInt("size", 20), req.Q("order") ?? "totalrank"));
                    return true;

                case "/api/suggest":
                    res.SetJson(await SuggestAsync(req.Q("keyword") ?? ""));
                    return true;

                case "/api/recommend":
                    res.SetJson(await RecommendAsync());
                    return true;

                case "/api/radio":
                    res.SetJson(await RadioAsync(req.Q("refresh") == "1"));
                    return true;

                case "/api/video":
                    res.SetJson(await VideoInfoAsync(req.Q("bvid")));
                    return true;

                case "/api/playurl":
                    res.SetJson(await PlayUrlAsync(req.Q("bvid"), req.Q("cid"), req.QInt("qn", 80)));
                    return true;

                case "/api/mv":
                    res.SetJson(await MvAsync(req, p));
                    return true;

                case "/api/subtitle":
                    res.SetJson(await SubtitlesAsync(req.Q("bvid"), req.Q("cid")));
                    return true;

                case "/api/fav/folders":
                    res.SetJson(await FavFoldersAsync());
                    return true;

                case "/api/fav/songs":
                    res.SetJson(await FavSongsAsync(req.Q("media_id"), req.QInt("page", 1)));
                    return true;

                case "/api/fallback":
                    res.SetJson(await FindByTitleAsync(req.Q("title"), req.Q("artist"), req.QDouble("duration"), req.QInt("want", 3)));
                    return true;

                case "/api/qr/generate":
                    res.SetJson(await QrGenerateAsync());
                    return true;

                case "/api/qr/poll":
                    res.SetJson(await QrPollAsync(req.Q("key")));
                    return true;

                case "/api/logout":
                    res.SetJson(Logout());
                    return true;

                case "/api/browser-login":
                    res.SetJson(await BrowserLoginAsync());
                    return true;

                case "/api/import-cookie":
                    res.SetJson(await ImportCookieAsync(req.Q("cookie")));
                    return true;
            }

            return false;
        }

        /* ================= 登录态 ================= */

        public bool IsLogged()
        {
            var sess = _http.GetCookie("SESSDATA");
            var dede = _http.GetCookie("DedeUserID");
            return !string.IsNullOrEmpty(sess) && !string.IsNullOrEmpty(dede);
        }

        public JsonNode Profile()
        {
            lock (_lock) return _profile?.DeepClone();
        }

        public Task<JsonNode> ProfileAsync(bool force) => GetProfileAsync(force);

        private async Task<JsonNode> GetProfileAsync(bool force = false)
        {
            if (!force)
            {
                lock (_lock) if (_profile != null) return _profile.DeepClone();
            }
            if (!IsLogged())
            {
                lock (_lock) _profile = null;
                return null;
            }

            var r = await BiliAsync("/x/web-interface/nav");
            if (J.Num(r, "code", -1) == 0 && J.At(r, "data") != null)
            {
                var p = new JsonObject
                {
                    ["mid"] = J.Num(r, "data.mid"),
                    ["name"] = J.Str(r, "data.uname"),
                    ["avatar"] = PicUrl(J.Str(r, "data.face")),
                    ["vip"] = J.Num(r, "data.vipStatus") > 0 || J.Num(r, "data.vip.status") > 0
                };
                lock (_lock) _profile = p;
            }
            return Profile();
        }

        private JsonObject Logout()
        {
            _http.Clear();
            lock (_lock) _profile = null;
            return new JsonObject { ["ok"] = true };
        }

        /// <summary>把整段 Cookie 头解析成键值表（跳过带空白的非法名与空值）</summary>
        private static Dictionary<string, string> ParseCookiePairs(string raw)
        {
            var map = new Dictionary<string, string>(StringComparer.Ordinal);
            var txt = Regex.Replace(raw ?? "", @"^\s*Cookie\s*:\s*", "", RegexOptions.IgnoreCase).Trim();
            if (txt.Length == 0) return map;
            foreach (var seg in Regex.Split(txt, @"[;\r\n]+"))
            {
                var s = seg.Trim();
                if (s.Length == 0) continue;
                int i = s.IndexOf('=');
                if (i <= 0) continue;
                var k = s.Substring(0, i).Trim();
                var v = s.Substring(i + 1).Trim().Trim('"');
                if (k.Length == 0 || k.Any(char.IsWhiteSpace)) continue;
                map[k] = v;
            }
            return map;
        }

        /// <summary>整罐替换 cookie（旧 jar 里的过期 SESSDATA/DedeUserID 不能残留）</summary>
        private bool ReplaceCookies(Dictionary<string, string> map)
        {
            _http.Clear();
            foreach (var kv in map) _http.SetCookie(kv.Key, kv.Value);
            _http.Save();
            lock (_lock) _profile = null;
            return IsLogged();
        }

        /// <summary>
        /// 浏览器登录（与网易云/QQ 同一套兜底）：弹出真实 Edge 窗口打开 B 站登录页，
        /// 用户正常登录（扫码/账号密码均可），成功后自动读回 cookie、校验账号并关窗。
        /// </summary>
        private async Task<JsonObject> BrowserLoginAsync()
        {
            JsonObject r;
            try
            {
                r = await _bridge.VisibleLoginAsync("https://passport.bilibili.com/login",
                    "bilibili.com", "bilibili.com", new[] { "SESSDATA", "DedeUserID" }, 300000, requireAll: true);
            }
            catch (Exception ex) { return new JsonObject { ["ok"] = false, ["message"] = "打开登录窗口失败：" + ex.Message }; }

            if (J.At(r, "ok") == null || J.Str(r, "ok") != "true")
                return new JsonObject
                {
                    ["ok"] = false,
                    ["cancelled"] = true,
                    ["message"] = J.Str(r, "message", "登录窗口已关闭，未获取到登录凭证")
                };

            var backup = _http.Snapshot();
            var fresh = new Dictionary<string, string>(StringComparer.Ordinal);
            if (J.At(r, "cookies") is JsonObject map)
                foreach (var kv in map)
                {
                    var v = kv.Value?.ToString();
                    if (string.IsNullOrEmpty(v)) continue;
                    fresh[kv.Key] = v;
                }

            if (!ReplaceCookies(fresh))
            {
                ReplaceCookies(backup);
                return new JsonObject { ["ok"] = false, ["message"] = "浏览器里没读到登录凭证（SESSDATA / DedeUserID），请重试" };
            }

            // 登录刚落地时平台偶尔慢半拍：最多校验 3 次；平台不认就回滚，不假装成功
            JsonNode prof = null;
            for (int i = 0; i < 3 && prof == null; i++)
            {
                if (i > 0) await Task.Delay(700);
                prof = await GetProfileAsync(true);
            }
            if (prof == null)
            {
                ReplaceCookies(backup);
                return new JsonObject
                {
                    ["ok"] = false,
                    ["message"] = "已读取到 Cookie，但平台未认可（可能登录没完成或凭证已失效），请重试"
                };
            }
            return new JsonObject { ["ok"] = true, ["logged"] = true, ["profile"] = prof.DeepClone() };
        }

        /// <summary>粘贴 Cookie 登录：整罐导入 → 校验必需凭证 → 用 nav 接口确认账号，失败回滚</summary>
        private async Task<JsonNode> ImportCookieAsync(string raw)
        {
            var backup = _http.Snapshot();
            JsonNode Fail(string msg)
            {
                ReplaceCookies(backup);
                return new JsonObject { ["ok"] = false, ["message"] = msg };
            }

            var fresh = ParseCookiePairs(raw);
            if (fresh.Count == 0) return Fail("没解析出任何 Cookie，请确认复制的是 `k=v; k=v` 形式");
            if (string.IsNullOrEmpty(fresh.GetValueOrDefault("SESSDATA")) || string.IsNullOrEmpty(fresh.GetValueOrDefault("DedeUserID")))
                return Fail("这段 Cookie 里缺少登录凭证（需要 SESSDATA 和 DedeUserID，请把整段 Cookie 都复制过来）");

            if (!ReplaceCookies(fresh)) return Fail("登录凭证不完整，请把整段 Cookie 都复制过来");
            var prof = await GetProfileAsync(true);
            if (prof == null)
                return Fail("平台不认这段凭证（可能已过期），请重新从浏览器复制整段 Cookie");

            return new JsonObject
            {
                ["ok"] = true,
                ["logged"] = true,
                ["profile"] = prof.DeepClone(),
                ["message"] = "登录成功"
            };
        }

        private async Task<JsonObject> QrGenerateAsync()
        {
            var r = await _http.SendAsync(Passport + "/x/passport-login/web/qrcode/generate?source=main-fe-header", absorbCookies: true);
            var key = J.Str(r.Json, "data.qrcode_key");
            var url = J.Str(r.Json, "data.url");
            if (string.IsNullOrEmpty(key) || string.IsNullOrEmpty(url))
                return new JsonObject { ["code"] = -1, ["message"] = "二维码生成失败" };

            _qr = new QrState { Key = key, At = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() };
            return new JsonObject
            {
                ["key"] = key,
                ["png"] = QrCode.DataUrl(url, 240),
                ["url"] = url,
                ["expires"] = 180
            };
        }

        private async Task<JsonObject> QrPollAsync(string key)
        {
            if (string.IsNullOrEmpty(key) || (_qr != null && _qr.Key != key))
                return new JsonObject { ["status"] = "expired", ["message"] = "二维码已失效" };

            var r = await _http.SendAsync(
                Passport + "/x/passport-login/web/qrcode/poll?qrcode_key=" + Uri.EscapeDataString(key),
                absorbCookies: true);
            var code = J.Num(r.Json, "data.code", -1);

            if (code == 86101) return new JsonObject { ["status"] = "waiting", ["message"] = "请用手机 App 扫码" };
            if (code == 86090) return new JsonObject { ["status"] = "scanned", ["message"] = "已扫码，请在手机上确认" };
            if (code == 86038) return new JsonObject { ["status"] = "expired", ["message"] = "二维码已过期，请刷新" };

            if (code == 0)
            {
                var crossUrl = J.Str(r.Json, "data.url");
                if (!IsLogged() && !string.IsNullOrEmpty(crossUrl))
                {
                    // 部分账号的凭证只在跳转响应里下发，主动跟一次
                    try { await _http.SendAsync(crossUrl, absorbCookies: true); } catch { }
                }
                var prof = await GetProfileAsync(true);
                return new JsonObject
                {
                    ["status"] = "ok",
                    ["message"] = "登录成功",
                    ["profile"] = prof?.DeepClone()
                };
            }

            return new JsonObject { ["status"] = "unknown", ["message"] = J.Str(r.Json, "data.message", "未知状态") };
        }

        /* ================= 请求与签名 ================= */

        /// <summary>与 JS encodeURIComponent 对齐：不转义 !'()*~</summary>
        private static string JsEnc(string s)
        {
            var e = Uri.EscapeDataString(s ?? "");
            return e.Replace("%21", "!").Replace("%27", "'").Replace("%28", "(").Replace("%29", ")").Replace("%2A", "*");
        }

        private static string Clean(string s) => Regex.Replace(s ?? "", "[!'()*]", "");

        private async Task InitVisitorAsync()
        {
            if (!string.IsNullOrEmpty(_buvid3)) return;
            try
            {
                var r = await _http.SendAsync(Api + "/x/frontend/finger/spi");
                if (J.Num(r.Json, "code", -1) == 0)
                {
                    _buvid3 = J.Str(r.Json, "data.b_3");
                    _buvid4 = J.Str(r.Json, "data.b_4");
                }
            }
            catch { }
        }

        private async Task<string> MixinKeyAsync()
        {
            if (!string.IsNullOrEmpty(_wbiKey) && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - _wbiAt < 6 * 3600_000L)
                return _wbiKey;

            try
            {
                var r = await _http.SendAsync(Api + "/x/web-interface/nav");
                var img = J.Str(r.Json, "data.wbi_img.img_url");
                var sub = J.Str(r.Json, "data.wbi_img.sub_url");
                if (string.IsNullOrEmpty(img) || string.IsNullOrEmpty(sub)) throw new Exception("nav 无 wbi_img");

                string FileStem(string u)
                {
                    var last = u.Split('/')[^1];
                    return last.Split('.')[0];
                }

                var raw = FileStem(img) + FileStem(sub);
                var sb = new StringBuilder();
                foreach (var i in MixinOrder) if (i < raw.Length) sb.Append(raw[i]);
                _wbiKey = sb.Length >= 32 ? sb.ToString(0, 32) : sb.ToString();
                _wbiAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                return _wbiKey;
            }
            catch
            {
                _wbiKey = "ea1db124af3c7062474693fa704f4ff8";   // 公开兜底值
                _wbiAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                return _wbiKey;
            }
        }

        private async Task<JsonNode> BiliAsync(string path, JsonObject prms = null, bool wbi = false, int retry = 2)
        {
            await InitVisitorAsync();
            prms ??= new JsonObject();

            if (wbi)
            {
                var key = await MixinKeyAsync();
                prms["wts"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds();

                var pairs = new List<(string key, string value)>();
                foreach (var kv in prms)
                {
                    var k = kv.Key;
                    if (Regex.IsMatch(k, "[!'()*]")) continue;
                    pairs.Add((k, Val(kv.Value)));
                }
                pairs.Sort((a, b) => string.CompareOrdinal(a.Item1, b.Item1));
                var query = string.Join("&", pairs.Select(x => JsEnc(x.Item1) + "=" + JsEnc(Clean(x.Item2))));
                prms["w_rid"] = CzPaths.Md5Hex(query + key);
            }

            var qs = string.Join("&", prms.Select(kv => JsEnc(kv.Key) + "=" + JsEnc(Val(kv.Value))));
            var url = (path.StartsWith("http", StringComparison.Ordinal) ? path : Api + path) + (qs.Length > 0 ? "?" + qs : "");

            var ck = _http.CookieHeader;
            if (!string.IsNullOrEmpty(_buvid3) || !string.IsNullOrEmpty(_buvid4))
            {
                var extra = new List<string>();
                if (!string.IsNullOrEmpty(_buvid3) && _http.GetCookie("buvid3") == null) extra.Add("buvid3=" + _buvid3);
                if (!string.IsNullOrEmpty(_buvid4) && _http.GetCookie("buvid4") == null) extra.Add("buvid4=" + _buvid4);
                if (extra.Count > 0) ck = string.IsNullOrEmpty(ck) ? string.Join("; ", extra) : ck + "; " + string.Join("; ", extra);
            }

            var headers = new Dictionary<string, string> { ["Accept"] = "application/json, text/plain, */*" };
            if (!string.IsNullOrEmpty(ck)) headers["Cookie"] = ck;

            JsonNode data = null;
            for (int attempt = 0; attempt <= retry; attempt++)
            {
                var r = await _http.SendAsync(url, extraHeaders: headers);
                data = r.Json;
                if (r.Status == 200 && !string.IsNullOrEmpty(r.Text) && J.Num(data, "code", 0) != -2) return data ?? new JsonObject();
                if (attempt < retry) await Task.Delay(180 * (attempt + 1));
            }
            return data ?? new JsonObject();
        }

        private static string Val(JsonNode n)
        {
            if (n == null) return "";
            if (n is JsonValue jv)
            {
                if (jv.TryGetValue<string>(out var s)) return s ?? "";
                if (jv.TryGetValue<bool>(out var b)) return b ? "true" : "false";
                if (jv.TryGetValue<int>(out var i)) return i.ToString(CultureInfo.InvariantCulture);
                if (jv.TryGetValue<long>(out var l)) return l.ToString(CultureInfo.InvariantCulture);
                if (jv.TryGetValue<double>(out var d)) return d.ToString(CultureInfo.InvariantCulture);
            }
            return n.ToJsonString().Trim('"');
        }

        /* ================= 数据映射 ================= */

        private static string StripTags(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var t = Regex.Replace(s, "<[^>]*>", "");
            return t.Replace("&amp;", "&").Replace("&quot;", "\"").Replace("&#39;", "'")
                    .Replace("&lt;", "<").Replace("&gt;", ">");
        }

        private static string SecToStr(double sec)
        {
            var s = (long)Math.Max(0, Math.Floor(sec));
            return (s / 60).ToString("00") + ":" + (s % 60).ToString("00");
        }

        private static string PicUrl(string s)
        {
            var u = s ?? "";
            if (u.StartsWith("//", StringComparison.Ordinal)) return "https:" + u;
            if (u.StartsWith("http://", StringComparison.Ordinal)) return "https://" + u.Substring(7);
            return u;
        }

        private static (string s, double sec) ParseDuration(JsonNode v)
        {
            if (v is JsonValue jv && (jv.TryGetValue<double>(out var dnum)))
                return (SecToStr(dnum), dnum);

            var raw = Val(v);
            var m = Regex.Match(raw, @"^(\d+):(\d{1,2})$");
            if (m.Success)
            {
                var sec = int.Parse(m.Groups[1].Value) * 60 + int.Parse(m.Groups[2].Value);
                return (SecToStr(sec), sec);
            }
            return (raw, 0);
        }

        private static JsonObject MapVideo(JsonNode v)
        {
            if (v == null) return null;
            var (durStr, durSec) = ParseDuration(J.At(v, "duration"));
            var o = new JsonObject
            {
                ["id"] = J.Str(v, "bvid"),
                ["bvid"] = J.Str(v, "bvid"),
                ["title"] = StripTags(J.Str(v, "title")),
                ["author"] = StripTags(J.Str(v, "author", J.Str(v, "owner.name"))),
                ["pic"] = PicUrl(J.Str(v, "pic")),
                ["duration"] = durStr,
                ["durationSec"] = (long)durSec,
                ["play"] = J.Num(v, "play", J.Num(v, "stat.view")),
                ["desc"] = Slice(StripTags(J.Str(v, "description", J.Str(v, "desc"))), 160),
                ["cid"] = J.Num(v, "cid"),
                ["tid"] = J.Num(v, "tid", J.Num(v, "typeid")),
                ["tname"] = StripTags(J.Str(v, "tname", J.Str(v, "typename")))
            };
            return o;
        }

        private static string Slice(string s, int n) => s == null ? "" : s.Length <= n ? s : s.Substring(0, n);

        private static (bool ok, int score) MusicVerdict(JsonNode v)
        {
            var tname = J.Str(v, "tname");
            var title = J.Str(v, "title");
            var sec = J.Dbl(v, "durationSec");

            if (tname.Length > 0 && (NonMusicTname.IsMatch(tname) || !MusicTname.IsMatch(tname)))
                return (false, 0);
            if (NonMusicTitle.IsMatch(title)) return (false, 0);
            if (sec > 0 && (sec < 45 || sec > 720)) return (false, 0);

            double score = 0;
            if (MusicTname.IsMatch(tname)) score += 20;
            if (MusicHint.IsMatch(title)) score += 8;
            if (Regex.IsMatch(title, "《[^》]{1,40}》")) score += 6;
            if (sec >= 100 && sec <= 420) score += 8;
            else if (sec > 420) score += 2;
            score += Math.Min(16, Math.Log10(J.Num(v, "play") + 1) * 2.5);
            return (score >= 12, (int)score);
        }

        /* ================= 业务 ================= */

        private async Task<JsonNode> SearchAsync(string keyword, int page, int size, string order)
        {
            page = page < 1 ? 1 : page;
            size = size <= 0 ? 20 : size;

            var r = await BiliAsync("/x/web-interface/wbi/search/type", new JsonObject
            {
                ["search_type"] = "video",
                ["keyword"] = keyword ?? "",
                ["page"] = page,
                ["page_size"] = size,
                ["order"] = order ?? "totalrank"
            }, wbi: true);

            if (J.Num(r, "code", -1) != 0)
                return new JsonObject
                {
                    ["code"] = J.Num(r, "code", -1),
                    ["message"] = J.Str(r, "message", "搜索失败"),
                    ["list"] = new JsonArray(),
                    ["page"] = page,
                    ["more"] = false
                };

            var list = new JsonArray();
            if (J.At(r, "data.result") is JsonArray arr)
                foreach (var v in arr)
                {
                    if (string.IsNullOrEmpty(J.Str(v, "bvid"))) continue;
                    var m = MapVideo(v);
                    if (m != null) list.Add(m);
                }

            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["page"] = page,
                ["more"] = list.Count >= size
            };
        }

        private async Task<JsonNode> LatestMusicAsync()
        {
            var r = await BiliAsync("/x/web-interface/newlist", new JsonObject { ["rid"] = 3, ["pn"] = 1, ["ps"] = 30 });
            var list = new JsonArray();
            if (J.At(r, "data.archives") is JsonArray arr)
                foreach (var v in arr)
                {
                    var m = MapVideo(v);
                    if (m == null || string.IsNullOrEmpty(J.Str(m, "id"))) continue;
                    if (!MusicVerdict(m).ok) continue;
                    list.Add(m);
                    if (list.Count >= 20) break;
                }
            return new JsonObject { ["code"] = 0, ["list"] = list };
        }

        private async Task<JsonNode> RadioAsync(bool force)
        {
            if (!force && _radio.List.Count > 0
                && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - _radio.At < 5 * 60_000L)
                return new JsonObject
                {
                    ["code"] = 0,
                    ["list"] = _radio.List.DeepClone(),
                    ["total"] = _radio.Total,
                    ["filtered"] = _radio.Filtered,
                    ["cached"] = true
                };

            var tasks = new[]
            {
                BiliAsync("/x/web-interface/ranking/v2", new JsonObject { ["rid"] = 3, ["type"] = "all" }),
                BiliAsync("/x/web-interface/newlist", new JsonObject { ["rid"] = 3, ["pn"] = 1, ["ps"] = 30 }),
                BiliAsync("/x/web-interface/dynamic/region", new JsonObject { ["rid"] = 3, ["pn"] = 1, ["ps"] = 30 })
            };
            await Task.WhenAll(tasks);

            var raw = new List<JsonNode>();
            foreach (var t in tasks)
            {
                if (J.At(t.Result, "data.list") is JsonArray a1) foreach (var x in a1) raw.Add(x);
                if (J.At(t.Result, "data.archives") is JsonArray a2) foreach (var x in a2) raw.Add(x);
            }

            var seen = new HashSet<string>();
            var scored = new List<(JsonObject item, int score)>();
            foreach (var v in raw)
            {
                var bvid = J.Str(v, "bvid");
                if (string.IsNullOrEmpty(bvid) || !seen.Add(bvid)) continue;
                var item = MapVideo(v);
                if (item == null || string.IsNullOrEmpty(J.Str(item, "title"))) continue;
                var (ok, score) = MusicVerdict(item);
                if (!ok) continue;
                scored.Add((item, score));
            }

            var sorted = scored.OrderByDescending(x => x.score).Take(40).Select(x => x.item).ToList();
            var list = new JsonArray();
            foreach (var s in sorted) list.Add(s.DeepClone());

            if (list.Count > 0)
                _radio = new RadioCache { At = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), List = list, Total = raw.Count, Filtered = raw.Count - list.Count };

            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["filtered"] = raw.Count - list.Count,
                ["total"] = raw.Count
            };
        }

        private async Task<JsonNode> RecommendAsync()
        {
            var rankTask = BiliAsync("/x/web-interface/ranking/v2", new JsonObject { ["rid"] = 3, ["type"] = "all" });
            var latestTask = LatestMusicAsync();
            var radioTask = RadioAsync(false);
            await Task.WhenAll(rankTask, latestTask, radioTask);

            var rankList = new JsonArray();
            if (J.At(rankTask.Result, "data.list") is JsonArray rl)
                foreach (var v in rl)
                {
                    var m = MapVideo(v);
                    if (m == null || string.IsNullOrEmpty(J.Str(m, "id"))) continue;
                    if (!MusicVerdict(m).ok) continue;
                    rankList.Add(m);
                }

            var newList = new JsonArray();
            if (J.At(latestTask.Result, "list") is JsonArray nl)
                foreach (var v in nl.Take(20)) newList.Add(v?.DeepClone());

            var popular = new JsonArray();
            if (J.At(radioTask.Result, "list") is JsonArray pl && pl.Count > 0)
                foreach (var v in pl.Take(20)) popular.Add(v?.DeepClone());
            else
                foreach (var v in rankList.Take(20)) popular.Add(v?.DeepClone());

            return new JsonObject
            {
                ["rank"] = rankList,
                ["newlist"] = newList,
                ["popular"] = popular
            };
        }

        private async Task<JsonNode> SuggestAsync(string keyword)
        {
            var kw = (keyword ?? "").Trim();
            if (kw.Length == 0) return new JsonObject { ["code"] = 0, ["list"] = new JsonArray() };

            var r = await SearchAsync(kw, 1, 20, "totalrank");
            var list = new JsonArray();
            if (J.Num(r, "code", -1) != 0)
                return new JsonObject { ["code"] = J.Num(r, "code", -1), ["message"] = "联想失败", ["list"] = list };

            if (J.At(r, "list") is JsonArray arr)
                foreach (var v in arr)
                {
                    var title = J.Str(v, "title");
                    if (NonMusicTitle.IsMatch(title)) continue;
                    var sec = J.Dbl(v, "durationSec");
                    if (sec > 0 && (sec < 45 || sec > 720)) continue;
                    if (!MusicVerdict(v).ok) continue;
                    list.Add(v?.DeepClone());
                    if (list.Count >= 6) break;
                }

            return new JsonObject { ["code"] = 0, ["list"] = list };
        }

        private async Task<JsonNode> VideoInfoAsync(string bvid)
        {
            var r = await BiliAsync("/x/web-interface/view", new JsonObject { ["bvid"] = bvid ?? "" });
            if (J.Num(r, "code", -1) != 0 || J.At(r, "data") == null)
                return new JsonObject { ["code"] = J.Num(r, "code", -1), ["message"] = J.Str(r, "message", "视频信息获取失败") };

            var d = J.At(r, "data");
            var pages = new JsonArray();
            if (J.At(d, "pages") is JsonArray ps)
                foreach (var p in ps)
                    pages.Add(new JsonObject
                    {
                        ["page"] = J.Num(p, "page"),
                        ["cid"] = J.Num(p, "cid"),
                        ["part"] = J.Str(p, "part"),
                        ["duration"] = SecToStr(J.Dbl(p, "duration"))
                    });

            return new JsonObject
            {
                ["code"] = 0,
                ["bvid"] = J.Str(d, "bvid"),
                ["aid"] = J.Num(d, "aid"),
                ["title"] = J.Str(d, "title"),
                ["author"] = J.Str(d, "owner.name"),
                ["pic"] = PicUrl(J.Str(d, "pic")),
                ["duration"] = SecToStr(J.Dbl(d, "duration")),
                ["durationSec"] = J.Num(d, "duration"),
                ["desc"] = Slice(StripTags(J.Str(d, "desc")), 200),
                ["cid"] = J.Num(d, "cid"),
                ["pages"] = pages
            };
        }

        private async Task<JsonNode> PlayUrlAsync(string bvid, string cid, int qn)
        {
            var prms = new JsonObject
            {
                ["bvid"] = bvid ?? "",
                ["cid"] = string.IsNullOrEmpty(cid) || cid == "0" ? "0" : cid,
                ["qn"] = qn <= 0 ? 80 : qn,
                ["fnver"] = 0,
                ["fourk"] = 1,
                ["fnval"] = 16
            };
            var r = await BiliAsync("/x/player/playurl", prms);
            var d = J.At(r, "data");

            var hasDashAudio = J.At(d, "dash.audio") is JsonArray da && da.Count > 0;
            var hasDurl = J.At(d, "durl") is JsonArray du && du.Count > 0;

            if (!hasDashAudio && !hasDurl)
            {
                prms["fnval"] = 4048;
                r = await BiliAsync("/x/player/playurl", prms);
                d = J.At(r, "data");
            }

            if (J.Num(r, "code", -1) != 0)
                return new JsonObject
                {
                    ["code"] = J.Num(r, "code", -1),
                    ["message"] = J.Str(r, "message", "音源解析失败") + (IsLogged() ? "" : "（未登录可能受限）")
                };

            string url = "";
            double bandwidth = 0;
            var desc = "";

            if (J.At(d, "dash.audio") is JsonArray audios && audios.Count > 0)
            {
                JsonNode best = null;
                double bestBw = -1;
                foreach (var a in audios)
                {
                    var bw = J.Dbl(a, "bandwidth");
                    if (bw > bestBw) { bestBw = bw; best = a; }
                }
                url = J.Str(best, "baseUrl");
                if (string.IsNullOrEmpty(url)) url = J.Str(best, "base_url");
                if (string.IsNullOrEmpty(url) && J.At(best, "backupUrl") is JsonArray bu && bu.Count > 0)
                {
                    var first = bu[0];
                    url = first is JsonValue fv && fv.TryGetValue<string>(out var fs) ? fs : J.Str(new JsonObject { ["u"] = first?.DeepClone() }, "u");
                }
                bandwidth = bestBw > 0 ? bestBw : 0;
                desc = Math.Round(bandwidth / 1000).ToString(CultureInfo.InvariantCulture) + " kbps";
            }
            else if (J.At(d, "durl") is JsonArray durls && durls.Count > 0)
            {
                url = J.Str(durls[0], "url");
                desc = "视频音轨";
            }

            if (string.IsNullOrEmpty(url))
                return new JsonObject { ["code"] = -2, ["message"] = "该视频没有可用音频流（可能需登录/会员或地区限制）" };

            var id = _engine.Tokens.AddAudio(url, Referer);
            return new JsonObject
            {
                ["code"] = 0,
                ["id"] = id,
                ["src"] = "/audio/" + id,
                ["quality"] = desc,
                ["bandwidth"] = (long)bandwidth,
                ["logged"] = IsLogged()
            };
        }

        private async Task<JsonNode> SubtitlesAsync(string bvid, string cid)
        {
            var r = await BiliAsync("/x/player/v2", new JsonObject { ["bvid"] = bvid ?? "", ["cid"] = cid ?? "" });
            var d = J.At(r, "data.data") ?? J.At(r, "data");
            var lines = new JsonArray();

            JsonNode sub = null;
            if (J.At(d, "subtitle.subtitles") is JsonArray subs)
            {
                foreach (var s in subs)
                {
                    var lan = J.Str(s, "lan");
                    if (Regex.IsMatch(lan, "zh-CN|zh-Hans|中文", RegexOptions.IgnoreCase)) { sub = s; break; }
                }
                if (sub == null && subs.Count > 0) sub = subs[0];
            }
            sub ??= J.At(d, "subtitle.ai_subtitle");

            var url = J.Str(sub, "subtitle_url");
            if (string.IsNullOrEmpty(url)) return new JsonObject { ["code"] = 0, ["lines"] = lines, ["lan"] = "" };
            if (url.StartsWith("//", StringComparison.Ordinal)) url = "https:" + url;

            try
            {
                var resp = await _http.SendAsync(url, extraHeaders: new Dictionary<string, string> { ["Referer"] = Referer });
                var body = J.At(resp.Json, "body") as JsonArray;
                if (body != null)
                    foreach (var b in body)
                    {
                        var text = Regex.Replace(J.Str(b, "content"), "<[^>]*>", "");
                        if (string.IsNullOrEmpty(text)) continue;
                        lines.Add(new JsonObject { ["t"] = J.Dbl(b, "from"), ["text"] = text });
                    }
                return new JsonObject
                {
                    ["code"] = 0,
                    ["lan"] = J.Str(sub, "lan_doc", J.Str(sub, "lan")),
                    ["lines"] = lines
                };
            }
            catch
            {
                return new JsonObject { ["code"] = 0, ["lines"] = lines, ["lan"] = "", ["message"] = "字幕读取失败" };
            }
        }

        private async Task<JsonNode> FavFoldersAsync()
        {
            if (!IsLogged()) return new JsonObject { ["code"] = -1, ["message"] = "请先登录" };
            var mid = _http.GetCookie("DedeUserID") ?? "";
            var r = await BiliAsync("/x/v3/fav/folder/created/list-all", new JsonObject { ["up_mid"] = mid, ["jsonp"] = "jsonp" });
            if (J.Num(r, "code", -1) != 0)
                return new JsonObject { ["code"] = J.Num(r, "code", -1), ["message"] = J.Str(r, "message", "收藏夹读取失败") };

            var list = new JsonArray();
            if (J.At(r, "data.list") is JsonArray arr)
                foreach (var f in arr)
                    list.Add(new JsonObject
                    {
                        ["id"] = J.Num(f, "id"),
                        ["name"] = J.Str(f, "title"),
                        ["count"] = J.Num(f, "media_count"),
                        ["cover"] = PicUrl(J.Str(f, "cover"))
                    });
            return new JsonObject { ["code"] = 0, ["list"] = list };
        }

        private async Task<JsonNode> FavSongsAsync(string mediaId, int page)
        {
            if (!IsLogged()) return new JsonObject { ["code"] = -1, ["message"] = "请先登录" };
            var r = await BiliAsync("/x/v3/fav/resource/list", new JsonObject
            {
                ["media_id"] = mediaId ?? "",
                ["pn"] = page < 1 ? 1 : page,
                ["ps"] = 20,
                ["platform"] = "web"
            });
            if (J.Num(r, "code", -1) != 0)
                return new JsonObject { ["code"] = J.Num(r, "code", -1), ["message"] = J.Str(r, "message", "收藏夹内容读取失败") };

            var list = new JsonArray();
            if (J.At(r, "data.medias") is JsonArray arr)
                foreach (var m in arr)
                {
                    if (string.IsNullOrEmpty(J.Str(m, "bvid"))) continue;
                    list.Add(new JsonObject
                    {
                        ["id"] = J.Str(m, "bvid"),
                        ["bvid"] = J.Str(m, "bvid"),
                        ["title"] = StripTags(J.Str(m, "title")),
                        ["author"] = StripTags(J.Str(m, "owner.name")),
                        ["pic"] = PicUrl(J.Str(m, "cover")),
                        ["duration"] = SecToStr(J.Dbl(m, "duration")),
                        ["durationSec"] = J.Num(m, "duration")
                    });
                }

            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["hasMore"] = J.Bool(r, "data.has_more")
            };
        }

        private async Task<JsonNode> CommentsAsync(string bvid, int page)
        {
            var info = await VideoInfoAsync(bvid);
            if (J.Num(info, "code", -1) != 0 || J.Num(info, "aid") == 0)
                return new JsonObject
                {
                    ["code"] = J.Num(info, "code", -1),
                    ["message"] = J.Str(info, "message", "视频信息读取失败"),
                    ["list"] = new JsonArray()
                };

            var r = await BiliAsync("/x/v2/reply", new JsonObject
            {
                ["oid"] = J.Num(info, "aid"),
                ["type"] = 1,
                ["ps"] = 20,
                ["pn"] = page < 1 ? 1 : page,
                ["sort"] = 2,
                ["nohot"] = 0
            });

            if (J.Num(r, "code", -1) != 0)
                return new JsonObject
                {
                    ["code"] = J.Num(r, "code", -1),
                    ["message"] = J.Str(r, "message", "评论读取失败（可能是充电专属/已关闭评论区）"),
                    ["list"] = new JsonArray()
                };

            var d = J.At(r, "data") ?? new JsonObject();

            JsonObject MapOne(JsonNode c)
            {
                var replies = new JsonArray();
                if (J.At(c, "replies") is JsonArray reps)
                    foreach (var x in reps.Where(x => !string.IsNullOrEmpty(J.Str(x, "content.message"))).Take(3))
                        replies.Add(new JsonObject
                        {
                            ["user"] = StripTags(J.Str(x, "member.uname")),
                            ["text"] = Regex.Replace(StripTags(J.Str(x, "content.message")), @"\[[^\]]{1,8}\]", "").Trim()
                        });

                return new JsonObject
                {
                    ["id"] = J.Str(c, "rpid"),
                    ["user"] = StripTags(J.Str(c, "member.uname", J.Str(c, "member.name", "用户"))),
                    ["avatar"] = PicUrl(J.Str(c, "member.avatar")),
                    ["text"] = Regex.Replace(StripTags(J.Str(c, "content.message", J.Str(c, "content.jump_url"))), @"\[[^\]]{1,8}\]", "").Trim(),
                    ["like"] = J.Num(c, "like"),
                    ["time"] = FmtDate(J.Dbl(c, "ctime")),
                    ["replies"] = replies
                };
            }

            var list = new JsonArray();
            var seen = new HashSet<string>();

            if (page == 1 && J.At(d, "hots") is JsonArray hots)
                foreach (var c in hots)
                {
                    var o = MapOne(c);
                    o["hot"] = 1;
                    seen.Add(J.Str(c, "rpid"));
                    list.Add(o);
                }

            if (J.At(d, "replies") is JsonArray repliesArr)
                foreach (var c in repliesArr)
                {
                    var rid = J.Str(c, "rpid");
                    if (!seen.Add(rid)) continue;
                    list.Add(MapOne(c));
                }

            var total = J.Num(d, "page.acount", list.Count);
            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["total"] = total,
                ["page"] = page,
                ["more"] = list.Count >= 20 && list.Count < total
            };
        }

        private static string FmtDate(double sec)
        {
            if (sec <= 0) return "";
            return DateTimeOffset.FromUnixTimeSeconds((long)sec).LocalDateTime.ToString("yyyy-MM-dd");
        }

        /* ================= 换源：按歌名在视频站找替代音源 ================= */

        /* B 站搜索的「keywords」字段会把原曲名拆成标签，简介/标题都可能被截断，故多路互补使用。
         * 评判原则（2026-12 重写）：宁缺毋滥。标题或《》里的歌名必须与搜索词近乎一致，
         * 只靠歌手、时长、热度加分绝不能顶替「歌名对不上」——以前「我想牵你的手」缺一个「着」
         * 被当成子串命中，换到的是《沉沦与遐想》（标题里恰好有「我想牵你的手」这句歌词）。 */

        /* 正向：原曲/官方/高音质/录音棚/MV 等「像正片」的信号；负向：翻唱/伴奏/教学/改编。
         * 只作小幅调整，不参与「歌名是否命中」的判定。 */
        /* 题材词：歌名本身就可能是「助眠/白噪音/电台…」，命中这些词的视频不能当 blocked 毙掉，
         * 反而算「题材正对」的加分项（见 SubjectGood）。 */
        private static readonly Regex FallbackSoftBlock = new(
            "(电台|直播|录播|回放|播客|相声|有声书|广播剧|解说|reaction|挑战|盘点|排行|榜单|十大|合集|合辑|串烧|一小时|1小时|小时循环|纯享|切片|片段合集|鬼畜|搞笑)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex SubjectGood = new(
            "(助眠|睡眠|白噪音|放松|轻音乐|纯音乐|钢琴|雨声|冥想|安神|催眠|晚安|ASMR|声药|音乐|歌曲|合唱|演唱|翻唱|伴奏|吉他|吉他弹唱|钢琴版)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex FallbackGood = new(
            "(原曲|原唱|官方|无损|Hi-?Res|HIFI|高音质|音质|纯音频|动态歌词|歌词版|完整版|录音棚|MV|4K|1080P)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex FallbackBad = new(
            "(翻唱|改编|remix|混音|降调|升调|变速|0\\.8x|0\\.9x|钢琴版|钢琴曲|吉他版|吉他弹唱|指弹|伴奏|纯音乐|消音|清唱|教学|教程|鼓谱|曲谱|乐谱|简谱|吉他谱|钢琴谱|指法|和弦|扒带|切片|片段|试听|铃声|前奏|高潮|加速版|慢放|慢摇|男声版|女声版)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static string NormText(string s)
        {
            var t = (s ?? "").ToLowerInvariant();
            // 全角转半角（数字/字母/括号），并去掉空白与标点
            var sb = new System.Text.StringBuilder(t.Length);
            foreach (var ch in t)
                sb.Append(ch >= '\uFF01' && ch <= '\uFF5E' ? (char)(ch - 0xFEE0) : ch == '\u3000' ? ' ' : ch);
            t = sb.ToString();
            t = Regex.Replace(t, @"[\s]+", "");
            return Regex.Replace(t, "[【】\\[\\]（）()《》\"'、,，.。!！?？~～\\-—–_/\\\\|:：;；*#@&+≈·•…]", "");
        }

        /* 判两串是否「近似同曲」：长度为 L 的短串能按顺序匹配长串中的全部字符，
         * 且长串最多多出 max(1, 4/L) 个字符（L≤4 时最多多 1 个，L≥8 时最多多 25%）。
         * 用来认「少字/多字/错字」的原曲，如「我想牵你的手」↔「我想牵着你的手」。 */
        private static bool IsSubsequence(string needle, string hay)
        {
            if (string.IsNullOrEmpty(needle) || string.IsNullOrEmpty(hay)) return false;
            int i = 0;
            foreach (var c in hay) { if (c == needle[i] && ++i == needle.Length) return true; }
            return false;
        }

        private static int EditDistance(string a, string b, int cap)
        {
            if (a.Length == 0) return b.Length;
            if (b.Length == 0) return a.Length;
            if (Math.Abs(a.Length - b.Length) > cap) return cap + 1;
            var prev = new int[b.Length + 1];
            var cur = new int[b.Length + 1];
            for (int j = 0; j <= b.Length; j++) prev[j] = j;
            for (int i = 1; i <= a.Length; i++)
            {
                cur[0] = i;
                int rowMin = cur[0];
                for (int j = 1; j <= b.Length; j++)
                {
                    int cost = a[i - 1] == b[j - 1] ? 0 : 1;
                    cur[j] = Math.Min(Math.Min(cur[j - 1] + 1, prev[j] + 1), prev[j - 1] + cost);
                    if (cur[j] < rowMin) rowMin = cur[j];
                }
                if (rowMin > cap) return cap + 1;
                (prev, cur) = (cur, prev);
            }
            return prev[b.Length];
        }

        /* 歌名匹配档位（0 认 / 1 可疑 / 2 命中 / 3 精确）：
         *   3 归一化后完全相同，或标题/《》里就是完整歌名
         *   2 标题/《》完整包含歌名（长歌名），或顺序包含且多字 ≤1（缺字/空耳）
         *   1 编辑距离小但顺序不保证（只可能是转写误差，不进候选）
         *   0 不认。特别注意：搜索词若只是「某首歌里的一句歌词」——例如「我想牵你的手」是
         *     《沉沦与遐想》的歌词——视频标题里最显眼的是《沉沦与遐想》，真正的歌名不是搜索词，
         *     这里必须判 0，而不是拿它去顶替原曲。 */
        private static int TitleTier(List<string> keys, string norm)
        {
            int best = 0;
            foreach (var k in keys)
            {
                if (k.Length == 0) continue;
                if (k == norm) return 3;
                if (norm.Length >= 5 && k.Contains(norm)) return 3;
                // 短歌名（<5 字）对整条长标题：只要完整出现在标题里，就认为近似命中
                // （视频站正片标题常把整段简介塞进标题，对短歌名再用「多出的字数」限制会误杀）
                if (norm.Length < 5 && k.Length > norm.Length && k.Contains(norm)) best = Math.Max(best, 2);

                int extra = Math.Abs(k.Length - norm.Length);
                int maxExtra = Math.Max(1, (Math.Min(k.Length, norm.Length) + 3) / 4);
                if (norm.Length >= 3 && k.Length > norm.Length && IsSubsequence(norm, k) && extra <= maxExtra) best = Math.Max(best, 2);
                else if (norm.Length >= 3 && norm.Length > k.Length && IsSubsequence(k, norm) && extra <= maxExtra) best = Math.Max(best, 2);
                else if (norm.Length >= 4)
                {
                    int cap = norm.Length >= 7 ? 2 : 1;
                    if (EditDistance(k, norm, cap) <= cap) best = Math.Max(best, 1);
                }
            }
            return best;
        }

        /* 去掉歌名里的括号注释：曲库/平台常把「广寒光(影视剧《明月曾照江东寒》插曲)」这种整串当歌名，
         * 但视频站只认歌名本身。中英文括号都处理，嵌套的《》随括号一起去掉。
         * 只去注释，不动歌名本身。 */
        private static string CleanTitle(string title)
        {
            var t = (title ?? "").Trim();
            if (t.Length == 0) return "";
            t = Regex.Replace(t, @"[（(【\[][^（()）【】\[\]]*[)）】\]]", "");
            // 括号去掉后可能剩下「XX 插曲 / XX 主题曲 / XX 片尾曲」这种「作品名 + 用途」尾巴，一并去掉
            t = Regex.Replace(t, @"\s*(插曲|主题曲|片头曲|片尾曲|推广曲|宣传曲|概念曲|背景音乐|BGM|配乐|原声)\s*$", "", RegexOptions.IgnoreCase);
            t = Regex.Replace(t, @"\s+", " ").Trim();
            return t.Length >= 2 ? t : (title ?? "").Trim();
        }

        // 歌手是否出现：归一化全文包含，或按分隔符拆开后任一段完整出现（≥2 字）
        private static bool ArtistHit(string hayNorm, string artistLower, string nArtist)
        {
            if (string.IsNullOrEmpty(artistLower) || artistLower.Length < 2) return false;
            if (!string.IsNullOrEmpty(nArtist) && hayNorm.Contains(nArtist)) return true;
            foreach (var part in Regex.Split(artistLower, "[/、,，&\\s]+"))
                if (part.Length >= 2) { var p = NormText(part); if (p.Length >= 2 && hayNorm.Contains(p)) return true; }
            return false;
        }

        // b 与 nTitle 是否「差不多是同一首歌名」（精确/近似），用来判断标题里的《》是不是别的歌
        private static bool IsNear(string b, string nTitle)
        {
            if (string.IsNullOrEmpty(b) || string.IsNullOrEmpty(nTitle)) return false;
            if (b == nTitle) return true;
            int extra = Math.Abs(b.Length - nTitle.Length);
            int maxExtra = Math.Max(1, (Math.Min(b.Length, nTitle.Length) + 3) / 4);
            if (nTitle.Length >= 3 && b.Length > nTitle.Length && IsSubsequence(nTitle, b) && extra <= maxExtra) return true;
            if (nTitle.Length >= 3 && nTitle.Length > b.Length && IsSubsequence(b, nTitle) && extra <= maxExtra) return true;
            if (nTitle.Length >= 4 && EditDistance(b, nTitle, 1) <= 1) return true;
            return false;
        }

        /* 弱分：歌名没对上（title-miss）时的「接近程度」，只用于最终兜底挑一条最接近的，
         * 平时（有正常命中时）不参与排序。数值都压得很低（< 40），保证不会盖过正常匹配。 */
        private static int WeakScore(string nt, string nHay, string artist, string nTitle, double sec, double durSec)
        {
            double sc = 0;
            // 标题与歌名/歌手的内容重合（核心）：歌名二元组 + 歌手名出现，权重最高
            double nameBit = 0;      // 歌名二元组
            double artistBit = 0;    // 歌手名是否出现
            // 字符二元组重叠率（歌名与标题）
            if (nTitle.Length >= 2 && nt.Length >= 2)
            {
                int hit = 0, tot = 0;
                for (int i = 0; i + 1 < nTitle.Length; i++)
                {
                    tot++;
                    if (nt.Contains(nTitle.Substring(i, 2))) hit++;
                }
                if (tot > 0) nameBit = 22.0 * hit / tot;
            }
            // 歌手：标题里出现，或标题里出现歌手名的任意 2 字片段（如「高效睡眠AYC」→ 睡眠）
            var aLower = (artist ?? "").Trim().ToLowerInvariant();
            var nArtist = NormText(artist);
            if (ArtistHit(nt, aLower, nArtist)) artistBit = 14;
            else if (ArtistHit(nHay, aLower, nArtist)) artistBit = 9;
            else
            {
                var cjkA = Regex.Replace(aLower, "[^\u4e00-\u9fff]", "");
                int ah = 0;
                for (int i = 0; i + 1 < cjkA.Length; i++)
                    if (nt.Contains(cjkA.Substring(i, 2))) ah++;
                if (ah > 0) artistBit = Math.Min(12, ah * 4);
            }
            // 歌名匹配优先（权重放大），歌手/时长/热度随后
            sc += nameBit * 2.2 + artistBit * 1.6;
            // 时长接近
            if (sec > 0 && durSec > 0)
            {
                var diff = Math.Abs(sec - durSec);
                if (diff <= 8) sc += 10;
                else if (diff <= 20) sc += 7;
                else if (diff <= 60) sc += 3;
            }
            if (FallbackGood.IsMatch(nt)) sc += 3;
            // 翻唱/伴奏压一点
            if (FallbackBad.IsMatch(nt)) sc -= 6;
            // 题材词重叠：歌名/歌手里出现的「题材词」（如 睡眠/助眠/白噪音/吉他/钢琴…）与视频标题/简介重合 → 加分
            var subjWords = new[] { "睡眠", "助眠", "白噪音", "放松", "轻音乐", "纯音乐", "钢琴", "吉他", "雨声", "冥想", "安神", "催眠", "晚安", "电台", "ASMR", "轻语", "纯音乐" };
            int subjHit = 0;
            foreach (var w in subjWords)
                if ((nTitle + NormText(CleanTitle(artist ?? "")) + NormText(artist)).Contains(w) && (nt + nHay).Contains(w)) subjHit++;
            if (subjHit > 0) sc += Math.Min(10, subjHit * 4);
            return (int)Math.Max(1, Math.Round(sc));
        }

        private static (int score, string why) FallbackScore(JsonNode v, string title, string artist, double durSec)
        {
            var t = J.Str(v, "title");
            var tLower = t.ToLowerInvariant();
            var descLower = J.Str(v, "desc").ToLowerInvariant();
            var hayLower = tLower + " " + descLower;
            if (t.Length == 0) return (-999, "no-title");
            // 阻断词（教学/鼓谱/相声等）不是「没匹配上」而是「不能用」：仍返回 -999，但最后兜底阶段会单独处理
            /* 阻断词：教学/鼓谱/相声/挑战/盘点… 这类「不能用」的过滤掉；
             * 但「助眠/睡眠/白噪音/电台/直播」等是**题材词**，歌名里本来就可能包含（如助眠、白噪音），
             * 不能因此把正片也毙掉——它们只在歌名本身没命中时才影响。 */
            if (FallbackBlock.IsMatch(t) && !FallbackSoftBlock.IsMatch(t)) return (-999, "blocked");

            var sec = J.Dbl(v, "durationSec");
            if (sec > 0 && (sec < 40 || sec > 720)) return (-999, "duration");

            var nTitle = NormText(title);
            var nClean = NormText(CleanTitle(title));
            if (nTitle.Length == 0) return (-999, "no-title");
            var nt = NormText(t);
            var nd = NormText(J.Str(v, "desc"));
            var nHay = nt + nd;

            /* 《书名号》的角色判定（放在最前，后面的匹配全部依赖它）：
             *   1) 书名号后紧跟「插曲/主题曲/片头曲/片尾曲/推广曲/宣传曲/概念曲/BGM/原声」→ 这是**作品名**
             *      （影视剧/动画/游戏），不是歌名。例：「广寒光《明月曾照江东寒》插曲-徐良&郭静」里
             *      《明月曾照江东寒》是剧名，歌名是外面那个「广寒光」。
             *   2) 其余书名号才是「歌名」候选。
             *   3) 出现「别的歌名」（既不是搜索词、也不是它的去注释版、也不在括号注释里）→ 一票否决，
             *      避免把「歌词里含搜索词的另一首歌」当原曲（旧 bug：我想牵你的手 → 《沉沦与遐想》）。 */
            var booksAll = Regex.Matches(t, "《([^》]{1,50})》").ToList();
            var workBooks = new HashSet<int>();
            for (int bi = 0; bi < booksAll.Count; bi++)
            {
                var after = t.Substring(Math.Min(t.Length, booksAll[bi].Index + booksAll[bi].Length));
                if (Regex.IsMatch(after, @"^\s*(插曲|主题曲|片头曲|片尾曲|推广曲|宣传曲|概念曲|背景音乐|BGM|配乐|原声)", RegexOptions.IgnoreCase))
                    workBooks.Add(bi);
            }
            var otherBooks = new List<string>();
            var workBookNames = new List<string>();
            for (int bi = 0; bi < booksAll.Count; bi++)
            {
                var nb = NormText(booksAll[bi].Groups[1].Value);
                if (nb.Length == 0) continue;
                if (workBooks.Contains(bi)) workBookNames.Add(nb); else otherBooks.Add(nb);
            }
            bool IsAnnotation(string b, string rawTitle)
            {
                foreach (Match m in Regex.Matches(rawTitle ?? "", @"[（(【\[][^（()）【】\[\]]*[)）】\]]"))
                {
                    if (NormText(m.Value).Contains(b)) return true;
                    if (NormText(Regex.Replace(m.Value, @"[（()）【】\[\]]", "")).Contains(b)) return true;
                }
                return false;
            }
            if (otherBooks.Any(b => b.Length >= 2 && !IsNear(b, nTitle) && !IsNear(b, nClean) && !IsAnnotation(b, t)))
                return (WeakScore(nt, nHay, artist, nTitle, sec, durSec), "title-miss");

            /* 匹配钥匙：
             *   · 标题本身
             *   · 歌名型书名号（otherBooks）
             *   · 作品名型书名号（workBookNames）**只有当它接近搜索词时才用**——这样
             *     「于朦胧《明月曾照江东寒》插曲」这种把剧名当歌名的投稿，搜「明月曾照江东寒」时仍能命中；
             *     而搜「广寒光」时它不会被拿来当歌名（因为不 near）。 */
            var keys = new List<string> { nt };
            keys.AddRange(otherBooks);
            foreach (var wb in workBookNames) if (IsNear(wb, nTitle) || (nClean.Length > 0 && IsNear(wb, nClean))) keys.Add(wb);

            var tier = TitleTier(keys, nTitle);
            if (nClean.Length > 0 && nClean != nTitle) tier = Math.Max(tier, TitleTier(keys, nClean));
            if (tier == 0)
            {
                // 标题本身对不上，再看简介里有没有完整歌名（有些投稿把歌名写在简介里）
                var dkeys = new List<string> { nd };
                dkeys.AddRange(otherBooks);
                tier = Math.Max(TitleTier(dkeys, nTitle), nClean.Length > 0 ? TitleTier(dkeys, nClean) : 0);
            }
            if (tier == 0) return (WeakScore(nt, nHay, artist, nTitle, sec, durSec), "title-miss");
            var allBooks = otherBooks.Concat(workBookNames).ToList();
            bool inTitle = tier >= 2 && (nt.Contains(nTitle) || allBooks.Any(b => b == nTitle || (nTitle.Length >= 4 && b.Contains(nTitle))));

            double score = 0;
            // 歌名：精确 70 / 近似 44（近似只允许进候选，最终是否采用由阈值决定）
            score += tier >= 3 ? 70 : (tier == 2 ? 44 : 36);

            // 翻唱/伴奏/教学类一律压到候选末尾（仍可被采用，但绝排在有正片时）
            if (FallbackBad.IsMatch(t)) score -= 55;

            // 歌手出现（标题或简介）加分；标题里就带歌手再加一点
            var nArtist = NormText(artist);
            var aLower = (artist ?? "").Trim().ToLowerInvariant();
            bool artistInTitle = ArtistHit(nt, aLower, nArtist);
            bool artistAnywhere = artistInTitle || ArtistHit(nHay, aLower, nArtist);
            if (artistInTitle) score += 34;
            else if (artistAnywhere) score += 22;

            // 时长：越接近原曲越可信（原曲时长优先，差值过大重罚）
            if (sec > 0 && durSec > 0)
            {
                var diff = Math.Abs(sec - durSec);
                if (diff <= 2) score += 42;
                else if (diff <= 5) score += 32;
                else if (diff <= 10) score += 20;
                else if (diff <= 20) score += 8;
                else if (diff <= 35) score -= 6;
                else if (diff > 60) score -= 35;
            }
            else if (sec >= 90 && sec <= 420) score += 8;

            if (FallbackGood.IsMatch(t)) score += 12;
            score += Math.Min(18, Math.Log10(J.Num(v, "play") + 1) * 2.6);

            return ((int)score, "ok");
        }

        private async Task<JsonNode> FindByTitleAsync(string title, string artist, double durSec, int want)
        {
            var clean = (title ?? "").Trim();
            if (clean.Length == 0) return new JsonObject { ["code"] = -1, ["message"] = "缺少歌名", ["list"] = new JsonArray() };

            var shortTitle = CleanTitle(clean);          // 去括号注释后的歌名（视频站通常只认这个）
            var a = (artist ?? "").Trim();

            /* 多路查询（去重）：
             *   1. 短歌名 + 主歌手     —— 最像人手输入，命中率最高
             *   2. 短歌名             —— 短歌名本身可搜（如「广寒光」）
             *   3. 完整歌名 + 歌手     —— 带「影视剧《…》插曲」这种注释时，直接搜往往搜不到
             *   4. 完整歌名           —— 兜底
             * 以前只有后两种：像「广寒光(影视剧《明月曾照江东寒》插曲)」这种歌名，B 站搜索结果里
             * 那条「广寒光《明月曾照江东寒》插曲」根本排不进前 30，于是换源直接判没找到。 */
            var queries = new List<string>();
            void AddQuery(string q)
            {
                q = (q ?? "").Trim();
                if (q.Length == 0) return;
                if (!queries.Contains(q, StringComparer.Ordinal)) queries.Add(q);
            }
            var mainArtist = a;
            foreach (var part in Regex.Split(a, "[/、,，&]+"))
                if (part.Trim().Length >= 2) { mainArtist = part.Trim(); break; }

            if (shortTitle.Length >= 2 && shortTitle != clean)
            {
                if (a.Length >= 2) AddQuery(shortTitle + " " + a);
                if (mainArtist.Length >= 2 && mainArtist != a) AddQuery(shortTitle + " " + mainArtist);
                AddQuery(shortTitle);
            }
            else if (a.Length >= 2)
            {
                AddQuery(shortTitle + " " + a);
            }
            if (a.Length >= 2) AddQuery(clean + " " + a);
            AddQuery(clean);

            var tasks = queries.Select(q => SearchAsync(q, 1, 30, "totalrank")).ToArray();
            await Task.WhenAll(tasks);

            var seen = new HashSet<string>();
            var pool = new List<JsonObject>();
            foreach (var task in tasks)
            {
                if (J.At(task.Result, "list") is not JsonArray arr) continue;
                foreach (var v in arr)
                {
                    var id = J.Str(v, "id");
                    if (string.IsNullOrEmpty(id) || !seen.Add(id)) continue;
                    if (v is JsonObject o) pool.Add(o);
                }
            }

            if (pool.Count == 0) return new JsonObject { ["code"] = 0, ["list"] = new JsonArray(), ["total"] = 0, ["query"] = string.Join(" / ", queries) };

            /* 用「完整歌名」和「去注释短歌名」各评一次：短歌名命中的正片（如「广寒光」）
             * 即使标题里没带剧名注释，也要能被认出来；完整歌名命中则照旧更精确。 */
            var scored = new List<(JsonObject v, int score, string why)>();
            var blocked = new List<JsonObject>();
            foreach (var v in pool)
            {
                var (s1, w1) = FallbackScore(v, clean, a, durSec);
                var best = s1;
                var bestWhy = w1;
                if (shortTitle.Length >= 2 && shortTitle != clean)
                {
                    var (s2, w2) = FallbackScore(v, shortTitle, a, durSec);
                    if (s2 > best) { best = s2; bestWhy = w2; }
                }
                if (best == -999)
                {
                    // blocked = 教学/鼓谱 这类不能用；duration/no-title 也直接排除
                    if (bestWhy == "blocked") blocked.Add(v);
                    continue;
                }
                // 需要区分「正常达标」「title-miss 弱分」：title-miss 的 why 就是它
                if (bestWhy == "ok" && best >= 58) scored.Add((v, best, "ok"));
                else scored.Add((v, best, "title-miss"));
            }
            scored.Sort((x, y) => y.score.CompareTo(x.score));

            var accepted = scored.Where(x => x.why == "ok").ToList();
            bool weak = false;
            if (accepted.Count == 0)
            {
                /* 没有「够格」的候选时，不直接判失败：
                 * 用户要求「尽量匹配不到也要找到最接近的一条」。
                 * 但也不能抓到一条"题目沾边、其实是教程/解说/搞笑"的：
                 *   1) 先从含题材词（睡眠/助眠/白噪音/音乐/吉他/钢琴/翻唱…）的候选里挑「时长最接近」的；
                 *   2) 都没有时，才退到弱分最高的一条（已排除教学/鼓谱/时长离谱）。
                 * 拿到的也会标记 _why=title-miss / weak=true，前端据此提示「没找到原曲，给你放了最接近的」。 */
                var musicLike = scored.Where(x => SubjectGood.IsMatch(J.Str(x.v, "title") + " " + J.Str(x.v, "desc"))).ToList();
                if (musicLike.Count > 0)
                {
                    // 题材对得上：时长越接近原曲越可能是同一首（或同一类）
                    var near2 = musicLike
                        .OrderBy(x =>
                        {
                            var sec = J.Dbl(x.v, "durationSec");
                            return durSec > 0 && sec > 0 ? Math.Abs(sec - durSec) : 9999;
                        })
                        .ThenByDescending(x => x.score)
                        .Take(1).ToList();
                    accepted = near2; weak = true;
                }
                else
                {
                    var near = scored.OrderByDescending(x => x.score).Take(1).ToList();
                    if (near.Count == 0)
                    {
                        // 全是 blocked：退一步只按「时长 + 热度」挑一条标题最像的，避免完全无歌可放
                        var fallback = pool
                            .Where(v => J.Str(v, "title").Length > 0)
                            .OrderByDescending(v => J.Num(v, "play"))
                            .Take(1).ToList();
                        if (fallback.Count > 0)
                        {
                            var o0 = fallback[0].DeepClone() as JsonObject;
                            if (o0 != null) { o0["_score"] = 1; o0["_why"] = "fallback"; }
                            return new JsonObject
                            {
                                ["code"] = 0,
                                ["list"] = new JsonArray { o0 },
                                ["total"] = 1,
                                ["weak"] = true,
                                ["query"] = string.Join(" / ", queries)
                            };
                        }
                    }
                    accepted = near;
                    weak = near.Count > 0;
                }
            }

            var list = new JsonArray();
            foreach (var s in accepted.Take(want <= 0 ? 3 : want))
            {
                var o = s.v.DeepClone() as JsonObject;
                if (o == null) continue;
                o["_score"] = s.score;
                o["_why"] = s.why;
                list.Add(o);
            }

            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["total"] = accepted.Count,
                ["weak"] = weak,
                ["query"] = string.Join(" / ", queries)
            };
        }

        /* ================= MV ================= */

        private async Task<JsonNode> MvAsync(CzRequest req, string p)
        {
            var src = (req.Q("source") ?? "bili").ToLowerInvariant();
            if (src == "qq" || src == "nc" || src == "netease")
                return NotAvailable(src, "该音源 MV 暂未接入");

            var bvid = Regex.Replace(req.Q("id") ?? "", "^bili-", "");
            if (string.IsNullOrWhiteSpace(bvid)) return NotAvailable(src, "缺少视频标识");

            var info = await VideoInfoAsync(bvid);
            if (J.Num(info, "code", -1) != 0) return NotAvailable(src, J.Str(info, "message", "视频信息读取失败"));

            var cid = req.Q("cid");
            if (string.IsNullOrEmpty(cid) || cid == "0")
                cid = J.Num(info, "cid").ToString(CultureInfo.InvariantCulture);

            // fnval=1 只给 durl（音视频复用 mp4），对 <video> 最省事；拿不到再退回 dash
            JsonNode d = null;
            foreach (var fnval in new[] { 1, 4048, 16 })
            {
                var r = await BiliAsync("/x/player/playurl", new JsonObject
                {
                    ["bvid"] = bvid,
                    ["cid"] = cid,
                    ["qn"] = 80,
                    ["fnver"] = 0,
                    ["fourk"] = 1,
                    ["fnval"] = fnval
                });
                if (J.Num(r, "code", -1) == 0 && J.At(r, "data") != null) { d = J.At(r, "data"); break; }
            }
            if (d == null) return NotAvailable(src, "视频流解析失败");

            var qualities = new List<(string key, string name, string url)>();

            if (J.At(d, "durl") is JsonArray durls)
            {
                var withUrl = durls.Where(x => !string.IsNullOrEmpty(J.Str(x, "url")))
                    .OrderByDescending(x => J.Num(x, "size")).ToList();
                if (withUrl.Count > 0)
                {
                    var q = (int)J.Num(d, "quality", 80);
                    var name = QnName.TryGetValue(q, out var n) ? n : "画质 " + q;
                    qualities.Add(("qn" + q, name, J.Str(withUrl[0], "url")));
                }
            }

            if (qualities.Count == 0 && J.At(d, "dash.video") is JsonArray vids && vids.Count > 0)
            {
                var seen = new HashSet<string>();
                foreach (var v in vids.OrderByDescending(v => J.Num(v, "id")))
                {
                    var id = (int)J.Num(v, "id");
                    var key = "q" + id;
                    if (!seen.Add(key)) continue;
                    var url = J.Str(v, "baseUrl");
                    if (string.IsNullOrEmpty(url)) url = J.Str(v, "base_url");
                    if (string.IsNullOrEmpty(url) && J.At(v, "backupUrl") is JsonArray bu && bu.Count > 0)
                        url = Val(bu[0]);
                    if (string.IsNullOrEmpty(url)) continue;
                    qualities.Add((key, QnName.TryGetValue(id, out var nm) ? nm : id + "P", url));
                }
            }

            if (qualities.Count == 0) return NotAvailable(src, "这个视频没有可播放的画质（可能需登录或大会员）");

            var want = req.Q("q") ?? "";
            var pick = qualities.FirstOrDefault(x => x.key == want);
            if (pick.url == null) pick = qualities[0];

            var local = "/video/" + _engine.Tokens.AddVideo(pick.url, Referer, "video/mp4");

            var qArr = new JsonArray();
            foreach (var (key, name, url) in qualities)
            {
                var localUrl = key == qualities[0].key && string.IsNullOrEmpty(want)
                    ? local
                    : "/api/mv?source=bili&id=" + Uri.EscapeDataString(req.Q("id") ?? "")
                      + (string.IsNullOrEmpty(req.Q("cid")) ? "" : "&cid=" + req.Q("cid"))
                      + "&q=" + Uri.EscapeDataString(key);
                qArr.Add(new JsonObject { ["key"] = key, ["name"] = name, ["url"] = localUrl });
            }

            return new JsonObject
            {
                ["code"] = 0,
                ["available"] = true,
                ["source"] = "bili",
                ["kind"] = "原生视频",
                ["url"] = local,
                ["cover"] = J.Str(info, "pic"),
                ["title"] = J.Str(info, "title"),
                ["author"] = J.Str(info, "author"),
                ["duration"] = J.Num(info, "durationSec"),
                ["qualities"] = qArr
            };
        }

        private static JsonNode NotAvailable(string src, string message) => new JsonObject
        {
            ["code"] = 0,
            ["available"] = false,
            ["message"] = message,
            ["source"] = src
        };
    }
}
