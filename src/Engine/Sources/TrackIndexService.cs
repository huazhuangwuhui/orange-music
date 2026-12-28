using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace OrangeJuiceMusic.Engine.Sources
{
    /// <summary>
    /// 曲目元数据索引（/api/index/*）。
    ///
    /// 三层结构：
    ///   1. 随包内置索引 index-tracks.txt（歌名|歌手|专辑|秒），毫秒级本地命中；
    ///   2. 本地未命中或命中不足时，实时查询两路免登录公开音源；
    ///   3. 实时补回的曲目自动追加到 index-fallback.txt 并进入内存索引，
    ///      下次同关键词直接本地命中，无需人工补录。
    /// </summary>
    internal sealed class TrackIndexService : ICzSource
    {
        private sealed class Row
        {
            public string Title, Author, Album;
            public int Sec;
            public int Heat;   // 离线合成的热度（第 5 列）：榜单 / 歌手热度 / 曲库规模 - 版本降权
            public string NT, NA, NL, NAll;
            public string[] NAParts;
            public bool Live;
        }

        private readonly Func<string> _baseUrl;
        private readonly string _seedFile;
        private readonly string _fallbackFile;
        private readonly string _coversFile;
        private readonly object _lock = new();
        private readonly List<Row> _rows = new();
        private readonly HashSet<string> _keys = new(StringComparer.Ordinal);
        private int _builtinCount;
        // 索引封面缓存：idx-id → 封面 URL（磁盘 index-covers.txt 持久化，空串表示本次会话已确认没有）
        private readonly ConcurrentDictionary<string, string> _covers = new(StringComparer.Ordinal);
        private readonly Dictionary<string, Row> _byId = new(StringComparer.Ordinal);
        private bool _idBuilt;
        private readonly SemaphoreSlim _coverGate = new(6);
        private static readonly HttpClient CoverHttp = new() { Timeout = TimeSpan.FromSeconds(4) };
        private static readonly Regex HtmlTagRe = new(@"<[^>]+>", RegexOptions.Compiled);
        private static readonly object CoverFileLock = new();
        // 歌手反查（懒加载）：归一化歌手名 → 曲目列表 / 展示名（首次用到 /api/index/artists 或 artist-songs 时构建）
        private readonly Dictionary<string, List<Row>> _artistRows = new(StringComparer.Ordinal);
        private readonly Dictionary<string, string> _artistNames = new(StringComparer.Ordinal);
        private bool _artistBuilt;
        private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(9) };

        private static readonly JsonSerializerOptions JsonOpts = new()
        {
            Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
        };

        public TrackIndexService(Func<string> baseUrl)
        {
            _baseUrl = baseUrl;
            CzPaths.EnsureDir();
            _seedFile = Path.Combine(CzPaths.DataDir, "index-tracks.txt");
            _fallbackFile = Path.Combine(CzPaths.DataDir, "index-fallback.txt");
            _coversFile = Path.Combine(CzPaths.DataDir, "index-covers.txt");
            LoadCovers();

            // 开发/独立引擎模式下 SeedData 未必跑过，这里兜底从随包种子目录拷一份
            if (!File.Exists(_seedFile))
            {
                foreach (var cand in new[]
                {
                    Path.Combine(CzPaths.WebRoot, "seed", "index-tracks.txt"),
                    Path.Combine(AppContext.BaseDirectory, "engine", "seed", "index-tracks.txt")
                })
                {
                    try
                    {
                        if (File.Exists(cand))
                        {
                            File.Copy(cand, _seedFile, false);
                            break;
                        }
                    }
                    catch { }
                }
            }
            Load();
        }

        private static string Clean(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var t = Regex.Replace(s.Replace('|', ' '), @"[\r\n\t]+", " ").Trim();
            return Regex.Replace(t, @"[\s;/、,，&]+$", "").Trim();
        }

        private static string Norm(string s) => CatalogKeys.Loose(s);

        private void Load()
        {
            lock (_lock)
            {
                _rows.Clear();
                _keys.Clear();
                _builtinCount = 0;
                if (File.Exists(_seedFile))
                {
                    foreach (var line in File.ReadLines(_seedFile, Encoding.UTF8))
                    {
                        var r = Parse(line, false);
                        if (r == null) continue;
                        if (AddLocked(r)) _builtinCount++;
                    }
                }
                _artistBuilt = false;
                _artistRows.Clear();
                _artistNames.Clear();
                _idBuilt = false;
                _byId.Clear();
                if (File.Exists(_fallbackFile))
                {
                    // 实时沉淀文件较大时只保留最近 50000 行，避免无限膨胀
                    var lines = File.ReadAllLines(_fallbackFile, Encoding.UTF8);
                    foreach (var line in lines.Skip(Math.Max(0, lines.Length - 50000)))
                    {
                        var r = Parse(line, true);
                        if (r != null) AddLocked(r);
                    }
                }
            }
        }

        private static Row Parse(string line, bool live)
        {
            if (string.IsNullOrWhiteSpace(line)) return null;
            var p = line.Split('|');
            if (p.Length < 2) return null;
            var title = Clean(p[0]);
            var author = Clean(p[1]);
            var album = p.Length > 2 ? Clean(p[2]) : "";
            int sec = 0;
            if (p.Length > 3) int.TryParse(p[3].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out sec);
            int heat = 0;
            if (p.Length > 4) int.TryParse(p[4].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out heat);
            if (string.IsNullOrEmpty(title) || string.IsNullOrEmpty(author) || sec < 10 || sec > 3600) return null;
            var r = new Row
            {
                Title = title, Author = author, Album = album, Sec = sec, Heat = Math.Max(0, heat),
                NT = Norm(title), NA = Norm(author), NL = Norm(album), Live = live
            };
            r.NAll = r.NT + " " + r.NA + " " + r.NL;
            r.NAParts = CatalogKeys.ArtistParts(r.Author).Select(Norm).ToArray();
            return r;
        }

        private bool AddLocked(Row r)
        {
            string key = r.NT + "|" + (r.NAParts.Length > 0 ? r.NAParts[0] : r.NA);
            if (_keys.Contains(key)) return false;
            _keys.Add(key);
            _rows.Add(r);
            return true;
        }

        /// <summary>曲目稳定 ID：由去重键派生的 idx- 前缀（前端据此走「曲库元数据 → B 站换源播放」路径）</summary>
        private static string RowId(Row r)
        {
            var key = r.NT + "|" + (r.NAParts.Length > 0 ? r.NAParts[0] : r.NA);
            return "idx-" + CatalogKeys.Hash(key, 12);
        }

        /// <summary>作者串拆成独立歌手（CatalogKeys.ArtistParts 之外再把 ';' 也拆开）</summary>
        private static IEnumerable<string> ArtistNames(string author)
        {
            if (string.IsNullOrWhiteSpace(author)) yield break;
            foreach (var p in CatalogKeys.ArtistParts(author))
            {
                foreach (var q in p.Split(new[] { ';', '；' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    var t = q.Trim();
                    if (t.Length > 0) yield return t;
                }
            }
        }

        /// <summary>懒构建「歌手 → 曲目」反查表（必须在 _lock 内调用）</summary>
        private void EnsureArtistIndexLocked()
        {
            if (_artistBuilt) return;
            _artistRows.Clear();
            _artistNames.Clear();
            var normCache = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var r in _rows)
            {
                foreach (var raw in ArtistNames(r.Author))
                {
                    if (!normCache.TryGetValue(raw, out var key))
                    {
                        key = Norm(raw);
                        normCache[raw] = key;
                    }
                    if (key.Length == 0) continue;
                    if (!_artistRows.TryGetValue(key, out var list))
                    {
                        _artistRows[key] = list = new List<Row>();
                        _artistNames[key] = raw;
                    }
                    list.Add(r);
                }
            }
            // 歌手页按热度降序：打开歌手先看到代表作，而不是索引里的入库顺序
            foreach (var kv in _artistRows)
                kv.Value.Sort((x, y) => y.Heat.CompareTo(x.Heat));
            _artistBuilt = true;
        }

        private static string[] Tokens(string keyword)
        {
            if (string.IsNullOrWhiteSpace(keyword)) return Array.Empty<string>();
            return keyword.Split(new[] { ' ', '\u3000', ',', '，' }, StringSplitOptions.RemoveEmptyEntries)
                .Select(Norm).Where(x => x.Length > 0).ToArray();
        }

        private static int Score(Row r, string[] tokens, string scope, string mode)
        {
            foreach (var t in tokens)
            {
                bool ok = scope switch
                {
                    "title" => Match(r.NT, t, mode),
                    "author" => Match(r.NA, t, mode),
                    "album" => Match(r.NL, t, mode),
                    _ => Match(r.NT, t, mode) || Match(r.NA, t, mode) || Match(r.NL, t, mode)
                };
                if (!ok) return -1;
            }
            int score = 0;
            var first = tokens[0];
            if (r.NT == first) score += 100;
            else if (r.NT.StartsWith(first, StringComparison.Ordinal)) score += 50;
            else if (r.NT.Contains(first, StringComparison.Ordinal)) score += 25;
            if (r.NA == first) score += 80;
            else if (r.NAParts.Any(a => a == first)) score += 60;
            else if (r.NA.Contains(first, StringComparison.Ordinal)) score += 15;
            // 专辑名加分只在「歌名/歌手都没命中」时才算，否则「专辑名恰好等于歌名」的翻唱会凭这 4 分压过原唱（如《吻得太逼真》半吨兄弟压张敬轩）
            if (!r.NT.Contains(first, StringComparison.Ordinal) && !r.NA.Contains(first, StringComparison.Ordinal)
                && r.NL.Contains(first, StringComparison.Ordinal)) score += 4;
            if (r.NT.Contains("串烧") || r.NL.Contains("COVER合集") || r.NL.Contains("cover合集")) score -= 30;
            if (r.Live) score += 2; // 同分下让刚实时补回的正式版本优先露出
            return score;
        }

        private static bool Match(string field, string token, string mode)
        {
            if (mode == "exact") return field == token;
            if (mode == "prefix") return field.StartsWith(token, StringComparison.Ordinal);
            return field.Contains(token, StringComparison.Ordinal);
        }

        private List<Row> SearchLocked(string[] tokens, string scope, string mode, int limit, int skip = 0,
            Dictionary<string, int> boost = null)
        {
            if (tokens.Length == 0) return new List<Row>();
            var scored = new List<(int Score, Row Row, int Heat)>();
            foreach (var r in _rows)
            {
                int s = Score(r, tokens, scope, mode);
                if (s >= 0) scored.Add((s, r, r.Heat + BoostOf(r, boost)));
            }
            // 匹配分优先（精确 > 前缀 > 包含），同分按热度降序（榜单/歌手/曲库规模 - 版本降权，外加搜索时的实时排名加权）
            return scored.OrderByDescending(x => x.Score).ThenByDescending(x => x.Heat)
                .Skip(Math.Max(0, skip)).Take(limit).Select(x => x.Row).ToList();
        }

        /// <summary>实时排名加权：QQ 搜索结果里同名同歌手的条目前 20 名按名次加分（越大越靠前），用于纠正离线热度对同名翻唱的误判</summary>
        private static int BoostOf(Row r, Dictionary<string, int> boost)
        {
            if (boost == null || boost.Count == 0) return 0;
            int best = 0;
            foreach (var a in r.NAParts)
            {
                if (boost.TryGetValue(r.NT + "|" + a, out int b) && b > best) best = b;
            }
            return best;
        }

        private static JsonObject RowJson(Row r)
        {
            return new JsonObject
            {
                ["id"] = RowId(r),
                ["title"] = r.Title,
                ["author"] = r.Author,
                ["album"] = r.Album,
                ["sec"] = r.Sec,
                ["heat"] = r.Heat,
                ["source"] = r.Live ? "live" : "index"
            };
        }

        private static int SecOf(JsonNode it)
        {
            if (it == null) return 0;
            if (int.TryParse(it["durationSec"]?.ToString(), out var a) && a > 0) return a;
            if (long.TryParse(it["durationMs"]?.ToString(), out var b) && b > 0) return (int)Math.Round(b / 1000.0);
            var dur = it["duration"]?.ToString() ?? "";
            var m = Regex.Match(dur, @"^(\d+):(\d{2})$");
            if (m.Success) return int.Parse(m.Groups[1].Value) * 60 + int.Parse(m.Groups[2].Value);
            return 0;
        }

        private async Task<List<Row>> LiveSearchAsync(string source, string keyword, int pages)
        {
            var found = new List<Row>();
            var baseUrl = _baseUrl?.Invoke();
            if (string.IsNullOrEmpty(baseUrl)) return found;
            for (int page = 1; page <= pages; page++)
            {
                try
                {
                    var url = baseUrl.TrimEnd('/') + "/api/" + source + "/search?keyword="
                        + Uri.EscapeDataString(keyword) + "&page=" + page;
                    var txt = await Http.GetStringAsync(url).ConfigureAwait(false);
                    var j = JsonNode.Parse(txt) as JsonObject;
                    var list = j?["list"] as JsonArray;
                    if (list == null || list.Count == 0) break;
                    foreach (var item in list)
                    {
                        var it = item as JsonObject;
                        if (it == null) continue;
                        var title = Clean(it["title"]?.ToString());
                        var author = Clean(it["author"]?.ToString());
                        var album = Clean(it["album"]?.ToString());
                        int sec = SecOf(it);
                        if (string.IsNullOrEmpty(title) || string.IsNullOrEmpty(author) || sec < 10 || sec > 3600) continue;
                        var r = Parse(string.Join('|', new[] { title, author, album, sec.ToString(CultureInfo.InvariantCulture) }), true);
                        if (r != null) found.Add(r);
                    }
                    var more = source == "nc" ? j?["more"]?.GetValue<bool>() : j?["hasMore"]?.GetValue<bool>();
                    if (more != true) break;
                }
                catch (Exception ex)
                {
                    CzLog.Error("warn", "index", "实时兜底查询失败：" + source + " " + ex.Message);
                    break;
                }
            }
            return found;
        }

        private int PersistFallback(IEnumerable<Row> rows)
        {
            try
            {
                CzPaths.EnsureDir();
                using var sw = new StreamWriter(_fallbackFile, true, new UTF8Encoding(false));
                foreach (var r in rows)
                {
                    var cols = new List<string> { r.Title, r.Author, r.Album, r.Sec.ToString(CultureInfo.InvariantCulture) };
                    if (r.Heat > 0) cols.Add(r.Heat.ToString(CultureInfo.InvariantCulture));
                    sw.WriteLine(string.Join('|', cols));
                }
                return 1;
            }
            catch (Exception ex)
            {
                CzLog.Error("warn", "index", "写入索引缓存失败：" + ex.Message);
                return 0;
            }
        }

        /* ================= 索引封面（按需补全 + 本地缓存） =================
         * 索引本身只有 歌名|歌手|专辑|秒，没有封面。这里按「歌名 + 主歌手」去公开
         * 搜索接口找同名同歌手的专辑封面（专辑 mid 拼 gtimg 封面地址），结果落盘到
         * index-covers.txt，之后秒回，不再联网。查不到的在本次会话内也记住（空串），
         * 避免每次渲染都重复请求。 */
        private void LoadCovers()
        {
            try
            {
                if (!File.Exists(_coversFile)) return;
                foreach (var line in File.ReadLines(_coversFile, Encoding.UTF8))
                {
                    int i = line.IndexOf('|');
                    if (i <= 4) continue;
                    var id = line.Substring(0, i).Trim();
                    var url = line.Substring(i + 1).Trim();
                    if (id.Length > 0 && url.Length > 0) _covers[id] = url;
                }
            }
            catch (Exception ex)
            {
                CzLog.Error("warn", "index", "读取封面缓存失败：" + ex.Message);
            }
        }

        private static void AppendCovers(IEnumerable<string> lines)
        {
            try
            {
                lock (CoverFileLock)
                {
                    CzPaths.EnsureDir();
                    var file = Path.Combine(CzPaths.DataDir, "index-covers.txt");
                    File.AppendAllLines(file, lines, new UTF8Encoding(false));
                }
            }
            catch (Exception ex)
            {
                CzLog.Error("warn", "index", "写入封面缓存失败：" + ex.Message);
            }
        }

        private void EnsureIdIndexLocked()
        {
            if (_idBuilt) return;
            _byId.Clear();
            foreach (var r in _rows) _byId[RowId(r)] = r;
            _idBuilt = true;
        }

        private static string StripHtml(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return HtmlTagRe.Replace(s, "").Trim();
        }

        /// <summary>按歌名 + 主歌手匹配公开搜索结果的专辑封面；未匹配到返回空串</summary>
        private async Task<string> ResolveCoverAsync(Row r)
        {
            var artist = CatalogKeys.PrimaryArtist(r.Author);
            if (artist.Length == 0) artist = r.Author;
            var kw = (r.Title + " " + artist).Trim();
            var url = "https://c.y.qq.com/soso/fcgi-bin/search_cp?w=" + Uri.EscapeDataString(kw)
                      + "&format=json&n=6&p=1";
            await _coverGate.WaitAsync().ConfigureAwait(false);
            try
            {
                using var req = new HttpRequestMessage(HttpMethod.Get, url);
                req.Headers.TryAddWithoutValidation("User-Agent",
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36");
                req.Headers.TryAddWithoutValidation("Referer", "https://y.qq.com/");
                using var resp = await CoverHttp.SendAsync(req).ConfigureAwait(false);
                if (!resp.IsSuccessStatusCode) return "";
                var txt = await resp.Content.ReadAsStringAsync().ConfigureAwait(false);
                var j = JsonNode.Parse(txt) as JsonObject;
                var list = j?["data"]?["song"]?["list"] as JsonArray;
                if (list == null) return "";
                foreach (var node in list)
                {
                    if (node is not JsonObject s) continue;
                    var title = StripHtml(s["songname"]?.ToString() ?? s["name"]?.ToString() ?? "");
                    if (title.Length == 0) continue;
                    var tn = CatalogKeys.TitleNorm(title);
                    if (tn.Length == 0) continue;
                    // 歌名必须同名（允许一方带后缀版本词），否则宁可不要封面也不张冠李戴
                    if (!(tn == r.NT || tn.Contains(r.NT) || r.NT.Contains(tn))) continue;
                    var albumMid = s["albummid"]?.ToString() ?? "";
                    if (albumMid.Length == 0) continue;

                    bool artistOk = false;
                    if (s["singer"] is JsonArray singers)
                    {
                        foreach (var sn in singers)
                        {
                            var name = CatalogKeys.Loose(sn?["name"]?.ToString() ?? "");
                            if (name.Length == 0) continue;
                            foreach (var ap in r.NAParts)
                            {
                                if (ap.Length >= 2 && (name.Contains(ap) || ap.Contains(name))) { artistOk = true; break; }
                            }
                            if (artistOk) break;
                        }
                    }
                    if (!artistOk) continue;
                    return "https://y.gtimg.cn/music/photo_new/T002R300x300M000" + albumMid + ".jpg";
                }
                return "";
            }
            catch (Exception ex)
            {
                CzLog.Error("warn", "index", "封面补全失败：" + r.Title + " - " + r.Author + "：" + ex.Message);
                return "";
            }
            finally
            {
                _coverGate.Release();
            }
        }

        /* ================= 搜索时的实时排名校正 =================
         * 离线热度只有「歌手级」信号，遇到同名翻唱偶尔会排反（例如 TC 的《叹》压过黄龄）。
         * 正式搜索（heat=1）时顺带拉一次 QQ 搜索前 20 条：
         *   ① 把「同名同歌手」的名次折成加分加在排序热度上（只有第 1 名有绝对优先权，
         *      用来压过歌手口碑分——如《下完这场雨》原唱后弦被热度高的翻唱压住）；
         *   ② 如果 QQ 第 1 名是「歌名完全一致」的条目、但本地索引里根本没有这首歌
         *      （如张学友《烦恼歌》：名单漏了他，索引里只有 8 首合唱），就把它补成候选并沉淀，
         *      否则搜索只会剩下一堆翻唱（半吨兄弟/李宇春 Live 等）。
         * 按关键词缓存 10 分钟，失败静默回退离线热度。 */
        private sealed class QqRankInfo
        {
            public Dictionary<string, int> Map = new(StringComparer.Ordinal);
            public Row Top;   // QQ 第 1 名且歌名与查询词一致（索引缺失时用于补缺）
        }

        private readonly ConcurrentDictionary<string, (DateTime At, QqRankInfo Info)> _qqRankCache = new(StringComparer.Ordinal);
        private static readonly HttpClient RankHttp = new() { Timeout = TimeSpan.FromSeconds(2.5) };

        private async Task<QqRankInfo> QqRankAsync(string kw, string[] tokens)
        {
            var info = new QqRankInfo();
            var cacheKey = kw.Trim().ToLowerInvariant();
            if (cacheKey.Length == 0) return info;
            if (_qqRankCache.TryGetValue(cacheKey, out var hit) && (DateTime.UtcNow - hit.At).TotalMinutes < 10)
                return hit.Info;
            var map = info.Map;
            var wantTitles = new HashSet<string>(tokens.Select(Norm), StringComparer.Ordinal);
            try
            {
                var url = "https://c.y.qq.com/soso/fcgi-bin/search_cp?w=" + Uri.EscapeDataString(kw.Trim())
                          + "&format=json&n=20&p=1";
                using var req = new HttpRequestMessage(HttpMethod.Get, url);
                req.Headers.TryAddWithoutValidation("User-Agent",
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36");
                req.Headers.TryAddWithoutValidation("Referer", "https://y.qq.com/");
                using var resp = await RankHttp.SendAsync(req).ConfigureAwait(false);
                if (resp.IsSuccessStatusCode)
                {
                    var txt = await resp.Content.ReadAsStringAsync().ConfigureAwait(false);
                    var j = JsonNode.Parse(txt) as JsonObject;
                    if (j?["data"]?["song"]?["list"] is JsonArray list)
                    {
                        int rank = 0;
                        foreach (var node in list)
                        {
                            if (node is JsonObject s)
                            {
                                var rawTitle = StripHtml(s["songname"]?.ToString() ?? "");
                                var tn = CatalogKeys.TitleNorm(rawTitle);
                                var singerNames = new List<string>();
                                if (s["singer"] is JsonArray singers)
                                {
                                    foreach (var sn in singers)
                                    {
                                        var rawName = sn?["name"]?.ToString() ?? "";
                                        if (rawName.Trim().Length > 0) singerNames.Add(Clean(rawName));
                                        var nm = CatalogKeys.Loose(rawName);
                                        if (nm.Length == 0 || tn.Length == 0) continue;
                                        var k = tn + "|" + nm;
                                        if (!map.ContainsKey(k)) map[k] = Math.Max(0, 800 - rank * 35);
                                    }
                                }
                                // 第 1 名有绝对优先权：原唱/权威版本 > 一切翻唱（含离线歌手口碑分造成的误判）
                                if (rank == 0 && tn.Length > 0 && wantTitles.Contains(tn) && singerNames.Count > 0
                                    && info.Top == null)
                                {
                                    int sec = 0;
                                    int.TryParse(s["interval"]?.ToString(), out sec);
                                    var album = Clean(s["albumname"]?.ToString() ?? "");
                                    if (sec >= 10 && sec <= 3600)
                                    {
                                        var line = string.Join('|', Clean(rawTitle), string.Join(" / ", singerNames),
                                            album, sec.ToString(CultureInfo.InvariantCulture));
                                        var row = Parse(line, false);
                                        if (row != null) info.Top = row;
                                    }
                                }
                            }
                            rank++;
                        }
                        // 第 1 名的加分改为固定高档：确保它压过任何靠歌手口碑/曲库规模攒出来的离线热度
                        var first = list.Count > 0 ? list[0] as JsonObject : null;
                        if (first != null && first["singer"] is JsonArray firstSingers)
                        {
                            var ftn = CatalogKeys.TitleNorm(StripHtml(first["songname"]?.ToString() ?? ""));
                            if (ftn.Length > 0)
                            {
                                foreach (var sn in firstSingers)
                                {
                                    var nm = CatalogKeys.Loose(sn?["name"]?.ToString() ?? "");
                                    if (nm.Length > 0) map[ftn + "|" + nm] = 3200;
                                }
                            }
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                CzLog.Error("warn", "index", "实时排名校正失败（回退离线热度）：" + ex.Message);
            }
            if (map.Count > 0)
            {
                if (_qqRankCache.Count > 400) _qqRankCache.Clear();
                _qqRankCache[cacheKey] = (DateTime.UtcNow, info);
            }
            return info;
        }

        public async Task<bool> HandleAsync(CzRequest req, string path, CzResponse res)
        {
            if (!path.StartsWith("/api/index/", StringComparison.Ordinal)) return false;
            // 仅放行本机来源，供本地验证工具跨端口读取；不对公网开放
            var origin = req.Header("Origin") ?? "";
            if (origin.StartsWith("http://127.0.0.1:", StringComparison.Ordinal)
                || origin.StartsWith("http://localhost:", StringComparison.Ordinal)
                || origin == "null")
            {
                res.SetHeader("Access-Control-Allow-Origin", origin == "null" ? "*" : origin);
                res.SetHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
            }
            if (req.Method == "OPTIONS") { res.SetText(""); return true; }
            var sub = path.Substring("/api/index/".Length);
            if (sub == "status")
            {
                lock (_lock)
                {
                    res.SetJson(new JsonObject
                    {
                        ["ok"] = true,
                        ["total"] = _rows.Count,
                        ["builtin"] = _builtinCount,
                        ["fallback"] = _rows.Count - _builtinCount,
                        ["fallbackFile"] = File.Exists(_fallbackFile)
                    });
                }
                return true;
            }
            if (sub == "covers")
            {
                var raw = req.Q("ids", "");
                var ids = raw.Split(',', StringSplitOptions.RemoveEmptyEntries)
                    .Select(x => x.Trim()).Where(x => x.Length > 0).Distinct().Take(40).ToList();
                var map = new JsonObject();
                List<Row> missing = new();
                lock (_lock)
                {
                    EnsureIdIndexLocked();
                    foreach (var id in ids)
                    {
                        if (_covers.TryGetValue(id, out var c))
                        {
                            if (!string.IsNullOrEmpty(c)) map[id] = c;
                            continue;
                        }
                        if (_byId.TryGetValue(id, out var row)) missing.Add(row);
                    }
                }
                if (missing.Count > 0)
                {
                    var results = await Task.WhenAll(
                        missing.Select(async r => (row: r, url: await ResolveCoverAsync(r).ConfigureAwait(false))))
                        .ConfigureAwait(false);
                    var fresh = new List<string>();
                    foreach (var (row, url) in results)
                    {
                        var id = RowId(row);
                        if (string.IsNullOrEmpty(url))
                        {
                            _covers.TryAdd(id, "");   // 本次会话记住「没有封面」，不重复查
                            continue;
                        }
                        _covers[id] = url;
                        map[id] = url;
                        fresh.Add(id + "|" + url);
                    }
                    if (fresh.Count > 0) AppendCovers(fresh);
                }
                res.SetJson(new JsonObject
                {
                    ["ok"] = true,
                    ["covers"] = map
                }.ToJsonString(JsonOpts));
                return true;
            }
            if (sub == "search" || sub == "fallback")
            {
                var kw = req.Q("keyword", "").Trim();
                var scope = req.Q("scope", "all");
                var mode = req.Q("mode", "contains");
                int limit = Math.Clamp(req.QInt("n", 60), 1, 300);
                var tokens = Tokens(kw);
                // page 仅对 /search 生效（搜索页触底加载）；/fallback 始终从头取
                int page = Math.Clamp(req.QInt("page", 1), 1, 500);
                int skip = sub == "search" ? (page - 1) * limit : 0;
                // 正式搜索（heat=1）额外拉一次 QQ 排名做同名纠偏；联想下拉不带 heat，保持纯离线毫秒级
                QqRankInfo qrank = null;
                if (sub == "search" && req.Q("heat", "0") == "1" && tokens.Length > 0)
                    qrank = await QqRankAsync(kw, tokens);
                var boost = qrank?.Map;
                List<Row> local;
                lock (_lock) local = SearchLocked(tokens, scope, mode, sub == "fallback" ? Math.Max(limit * 3, 300) : limit, skip, boost);

                // 索引缺失的原唱补缺：QQ 第 1 名是同名条目但本地索引里没有（如张学友《烦恼歌》）→ 补进候选并沉淀
                if (qrank?.Top != null && sub == "search" && skip == 0)
                {
                    var top = qrank.Top;
                    var key = top.NT + "|" + (top.NAParts.Length > 0 ? top.NAParts[0] : top.NA);
                    bool added = false;
                    lock (_lock)
                    {
                        if (!_keys.Contains(key))
                        {
                            top.Heat = Math.Max(top.Heat, 1500);   // 基准热度：之后离线也压得住同名翻唱
                            added = AddLocked(top);
                            if (added)
                            {
                                _artistBuilt = false;
                                _artistRows.Clear();
                                _artistNames.Clear();
                                _idBuilt = false;
                                _byId.Clear();
                            }
                        }
                    }
                    if (added)
                    {
                        PersistFallback(new[] { top });
                        local = local.Concat(new[] { top })
                            .OrderByDescending(r => Score(r, tokens, scope, mode))
                            .ThenByDescending(r => r.Heat + BoostOf(r, boost))
                            .Take(limit).ToList();
                    }
                }

                if (sub == "search" || (sub == "fallback" && tokens.Length > 0 && req.Q("live", "1") != "0"))
                {
                    int liveCount = 0, added = 0;
                    var freshAll = new List<Row>();
                    if (sub == "fallback")
                    {
                        int pages = Math.Clamp(req.QInt("pages", 3), 1, 8);
                        var live = await Task.WhenAll(
                            LiveSearchAsync("qq", kw, pages),
                            LiveSearchAsync("nc", kw, pages)).ConfigureAwait(false);
                        var seenLocal = new HashSet<string>(StringComparer.Ordinal);
                        foreach (var r in local)
                            foreach (var a in r.NAParts)
                                seenLocal.Add(r.NT + "|" + a);
                        foreach (var batch in live)
                        {
                            foreach (var r in batch)
                            {
                                liveCount++;
                                var key = r.NT + "|" + (r.NAParts.Length > 0 ? r.NAParts[0] : r.NA);
                                if (seenLocal.Contains(key)) continue;
                                if (!tokens.Any(t => r.NT.Contains(t, StringComparison.Ordinal)
                                    || r.NA.Contains(t, StringComparison.Ordinal)
                                    || r.NL.Contains(t, StringComparison.Ordinal))) continue;
                                seenLocal.Add(key);
                                freshAll.Add(r);
                            }
                        }
                        lock (_lock)
                        {
                            foreach (var r in freshAll)
                                if (AddLocked(r)) added++;
                        }
                        if (freshAll.Count > 0) PersistFallback(freshAll.Take(200));
                    }
                    var merged = local.Concat(freshAll)
                        .OrderByDescending(r => Score(r, tokens, scope, mode))
                        .ThenByDescending(r => r.Heat + BoostOf(r, boost))
                        .Take(limit).ToList();
                    var arr = new JsonArray();
                    foreach (var r in merged) arr.Add(RowJson(r));
                    var freshArr = new JsonArray();
                    foreach (var r in freshAll.OrderByDescending(r => Score(r, tokens, scope, mode)).Take(30))
                        freshArr.Add(RowJson(r));
                    res.SetJson(new JsonObject
                    {
                        ["ok"] = true,
                        ["keyword"] = kw,
                        ["total"] = local.Count + freshAll.Count,
                        ["localCount"] = local.Count,
                        ["liveCount"] = liveCount,
                        ["added"] = added,
                        ["list"] = arr,
                        ["fresh"] = freshArr
                    }.ToJsonString(JsonOpts));
                }
                else
                {
                    var arr = new JsonArray();
                    foreach (var r in local) arr.Add(RowJson(r));
                    res.SetJson(new JsonObject
                    {
                        ["ok"] = true,
                        ["keyword"] = kw,
                        ["total"] = local.Count,
                        ["localCount"] = local.Count,
                        ["list"] = arr
                    }.ToJsonString(JsonOpts));
                }
                return true;
            }
            if (sub == "artists")
            {
                var kw = req.Q("keyword", "").Trim();
                int n = Math.Clamp(req.QInt("n", 12), 1, 60);
                var arr = new JsonArray();
                int total;
                lock (_lock)
                {
                    EnsureArtistIndexLocked();
                    var k = Norm(kw);
                    var hits = new List<(int Rank, int Count, string Name)>();
                    foreach (var kv in _artistRows)
                    {
                        if (k.Length > 0 && !kv.Key.Contains(k, StringComparison.Ordinal)) continue;
                        int rank = kv.Key == k ? 0 : (kv.Key.StartsWith(k, StringComparison.Ordinal) ? 1 : 2);
                        hits.Add((rank, kv.Value.Count, _artistNames[kv.Key]));
                    }
                    total = hits.Count;
                    foreach (var h in hits.OrderBy(x => x.Rank).ThenByDescending(x => x.Count)
                                 .ThenBy(x => x.Name, StringComparer.Ordinal).Take(n))
                    {
                        arr.Add(new JsonObject
                        {
                            ["id"] = h.Name,
                            ["name"] = h.Name,
                            ["cover"] = "",
                            ["songCount"] = h.Count,
                            ["source"] = "index"
                        });
                    }
                }
                res.SetJson(new JsonObject
                {
                    ["ok"] = true,
                    ["keyword"] = kw,
                    ["total"] = total,
                    ["list"] = arr
                }.ToJsonString(JsonOpts));
                return true;
            }
            if (sub == "artist-songs")
            {
                var name = req.Q("name", "").Trim();
                int n = Math.Clamp(req.QInt("n", 300), 1, 1000);
                int offset = Math.Max(0, req.QInt("offset", 0));
                var arr = new JsonArray();
                bool found = false;
                string disp = name;
                int total = 0;
                lock (_lock)
                {
                    EnsureArtistIndexLocked();
                    var k = Norm(name);
                    if (k.Length > 0 && _artistRows.TryGetValue(k, out var rows))
                    {
                        found = true;
                        disp = _artistNames[k];
                        total = rows.Count;
                        foreach (var r in rows.Skip(offset).Take(n)) arr.Add(RowJson(r));
                    }
                }
                if (!found)
                {
                    res.SetJson(new JsonObject
                    {
                        ["ok"] = false, ["code"] = -1,
                        ["message"] = "索引里没有找到这位歌手",
                        ["name"] = name, ["list"] = arr
                    }.ToJsonString(JsonOpts));
                }
                else
                {
                    res.SetJson(new JsonObject
                    {
                        ["ok"] = true, ["code"] = 0,
                        ["id"] = name, ["name"] = disp,
                        ["total"] = total, ["offset"] = offset,
                        ["list"] = arr, ["source"] = "index"
                    }.ToJsonString(JsonOpts));
                }
                return true;
            }
            if (sub == "reload")
            {
                Load();
                lock (_lock)
                {
                    res.SetJson(new JsonObject { ["ok"] = true, ["total"] = _rows.Count, ["builtin"] = _builtinCount });
                }
                return true;
            }
            return false;
        }
    }
}
