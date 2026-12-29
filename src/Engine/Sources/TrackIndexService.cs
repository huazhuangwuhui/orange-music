using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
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
            public string NT, NA, NL;
            // 多歌手拆分后的归一化艺名；单歌手曲目（约 77%）留 null，直接用 NA 当作唯一分部（省一份数组+字符串）
            public string[] NAParts;
            public bool Live;
        }

        // 启动时同步预载的行数（种子按热度降序排好，先载最热的一批，其余后台补齐）
        private const int PreloadLines = 80000;

        private readonly Func<string> _baseUrl;
        private readonly string _seedFile;
        private readonly string _fallbackFile;
        private readonly string _coversFile;
        private readonly string _artistFilledFile;
        private readonly object _lock = new();
        private readonly List<Row> _rows = new();
        private readonly HashSet<string> _keys = new(StringComparer.Ordinal);
        private int _builtinCount;
        private bool _loading;   // 种子剩余部分正在后台补载（/api/index/status 可查）
        private int _loadGen;    // reload 时递增，旧的后台加载线程看到代号变了就退出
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
        // 艺人简称 → 规范化全名（1.20.12.0）：「邓紫棋」→「g.e.m.邓紫棋」。补全按简称成功抓到歌后记下来，
        // 歌手反查表会把同一批曲目同时挂到简称名下，搜索/歌手页按简称也能找到这位歌手。
        private readonly Dictionary<string, string> _artistAlias = new(StringComparer.Ordinal);
        // 别名的展示名（用户原来写的那个串，如「邓紫棋」）——反查表里没记录时用它当 display name
        private readonly Dictionary<string, string> _artistAliasDisplay = new(StringComparer.Ordinal);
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
            _artistFilledFile = Path.Combine(CzPaths.DataDir, "index-artist-filled.txt");
            LoadCovers();
            LoadArtistFilled();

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

        /// <summary>清洗单行字段：'|'→空格、[\r\n\t]+ 折叠成空格、Trim、去掉尾部 [\s;/、,，&]+。
        /// 热路径（索引每行 3 个字段）手写扫描，不走正则；无变化时直接返回原串实例（零分配）</summary>
        private static string Clean(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            int n = s.Length;
            bool maybe = false;
            for (int i = 0; i < n; i++)
            {
                char c0 = s[i];
                if (c0 == '|' || c0 == '\r' || c0 == '\n' || c0 == '\t' || c0 == ';' || c0 == '/' || c0 == '、' || c0 == ',' || c0 == '，' || c0 == '&' || char.IsWhiteSpace(c0))
                {
                    maybe = true; break;
                }
            }
            if (!maybe) return s;

            var buf = new char[n];
            int len = 0;
            bool prevCtrl = false;
            for (int i = 0; i < n; i++)
            {
                char c = s[i];
                if (c == '\r' || c == '\n' || c == '\t')
                {
                    if (prevCtrl) continue;
                    buf[len++] = ' ';
                    prevCtrl = true;
                    continue;
                }
                prevCtrl = false;
                buf[len++] = c == '|' ? ' ' : c;
            }
            int st = 0, en = len;
            while (st < en && char.IsWhiteSpace(buf[st])) st++;
            while (en > st && char.IsWhiteSpace(buf[en - 1])) en--;
            while (en > st)
            {
                char c = buf[en - 1];
                if (char.IsWhiteSpace(c) || c == ';' || c == '/' || c == '、' || c == ',' || c == '，' || c == '&') en--;
                else break;
            }
            if (en - st == n)
            {
                bool same = true;
                for (int i = 0; i < n; i++) if (s[i] != buf[st + i]) { same = false; break; }
                if (same) return s;
            }
            return en > st ? new string(buf, st, en - st) : "";
        }

        private static string Norm(string s) => CatalogKeys.Loose(s);

        private void Load()
        {
            int gen;
            lock (_lock)
            {
                gen = ++_loadGen;
                _rows.Clear();
                _keys.Clear();
                _builtinCount = 0;
                _loading = false;
                _artistBuilt = false;
                _artistRows.Clear();
                _artistNames.Clear();
                _idBuilt = false;
                _byId.Clear();
                if (File.Exists(_seedFile))
                {
                    FileStream fs = null;
                    StreamReader sr = null;
                    try
                    {
                        fs = new FileStream(_seedFile, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 16);
                        sr = new StreamReader(fs, Encoding.UTF8, true, 1 << 16);
                        // 种子按热度降序排好：先同步预载头部热歌，保证启动/首搜够快；剩余部分交给后台线程补齐
                        int read = 0;
                        string line;
                        while (read < PreloadLines && (line = sr.ReadLine()) != null)
                        {
                            read++;
                            var r = Parse(line, false);
                            if (r == null) continue;
                            if (AddLocked(r)) _builtinCount++;
                        }
                        var next = sr.ReadLine();
                        if (next != null)
                        {
                            _loading = true;
                            var reader = sr;
                            var stream = fs;
                            sr = null;
                            fs = null;   // 所有权交给后台线程，由它负责释放
                            Task.Run(() => LoadRest(gen, next, reader, stream));
                        }
                    }
                    finally
                    {
                        if (sr != null) sr.Dispose();
                        if (fs != null) fs.Dispose();
                    }
                }
                if (File.Exists(_fallbackFile))
                {
                    // 实时沉淀文件较大时只保留最近 50000 行，避免无限膨胀
                    var lines = File.ReadAllLines(_fallbackFile, Encoding.UTF8);
                    foreach (var line in lines.Skip(Math.Max(0, lines.Length - 50000)))
                    {
                        var r = Parse(line, true);
                        if (r == null) continue;
                        // 与补全过滤一致：伴奏/纯音乐/铃声等噪音类不读回（旧版本已落盘的也能被这次挡掉）
                        if (FillNoiseRe.IsMatch(r.Title)) continue;
                        AddLocked(r);
                    }
                }
            }
        }

        /// <summary>后台补齐种子剩余部分：每 4000 行成批加锁合并一次，期间搜索照常响应；/reload 换代后自动退出</summary>
        private void LoadRest(int gen, string firstLine, StreamReader sr, FileStream fs)
        {
            try
            {
                const int Batch = 4000;
                var batch = new List<Row>(Batch);
                string line = firstLine;
                while (true)
                {
                    batch.Clear();
                    while (batch.Count < Batch && line != null)
                    {
                        var r = Parse(line, false);
                        if (r != null) batch.Add(r);
                        line = sr.ReadLine();
                    }
                    if (batch.Count > 0)
                    {
                        lock (_lock)
                        {
                            if (gen != _loadGen) return;
                            foreach (var r in batch)
                                if (AddLocked(r)) _builtinCount++;
                            // 歌手反查 / 封面 id 索引是按已载入行懒构建的：数据变多后作废，下次用到时按最新全量重建
                            if (_artistBuilt) { _artistBuilt = false; _artistRows.Clear(); _artistNames.Clear(); }
                            if (_idBuilt) { _idBuilt = false; _byId.Clear(); }
                        }
                    }
                    if (line == null) break;
                    Thread.Sleep(0);   // 让出时间片，别和搜索请求抢 CPU
                }
                lock (_lock) { if (gen == _loadGen) _loading = false; }
            }
            catch (Exception ex)
            {
                CzLog.Error("warn", "index", "后台补载索引失败：" + ex.Message);
                lock (_lock) { if (gen == _loadGen) _loading = false; }
            }
            finally
            {
                try { sr.Dispose(); } catch { }
                try { fs.Dispose(); } catch { }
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
            // 多歌手才拆数组；单歌手不分配数组和归一化串，读的时候把 NA 当唯一分部（见 FirstPart / HasPart）
            var rawParts = CatalogKeys.ArtistParts(author);
            if (rawParts.Length > 1)
            {
                var np = new string[rawParts.Length];
                var pc = 0;
                foreach (var part in rawParts)
                {
                    var nm = Norm(part);
                    if (nm.Length > 0) np[pc++] = nm;
                }
                if (pc > 1)
                {
                    if (pc != np.Length) Array.Resize(ref np, pc);
                    r.NAParts = np;
                }
            }
            return r;
        }

        /// <summary>歌手拆分后的第一分部：多歌手取首个艺名，单歌手直接是 NA</summary>
        private static string FirstPart(Row r) => r.NAParts != null && r.NAParts.Length > 0 ? r.NAParts[0] : r.NA;

        private static bool HasPart(Row r, string token)
        {
            if (r.NAParts == null || r.NAParts.Length == 0) return r.NA == token;
            foreach (var a in r.NAParts) if (a == token) return true;
            return false;
        }

        private bool AddLocked(Row r)
        {
            string key = r.NT + "|" + FirstPart(r);
            if (_keys.Contains(key)) return false;
            _keys.Add(key);
            _rows.Add(r);
            return true;
        }

        /// <summary>曲目稳定 ID：由去重键派生的 idx- 前缀（前端据此走「曲库元数据 → B 站换源播放」路径）</summary>
        private static string RowId(Row r)
        {
            var key = r.NT + "|" + FirstPart(r);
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
            // 1.20.12.0 简称别名：「邓紫棋」→「g.e.m.邓紫棋」：把全名歌手的曲目也挂一份到简称名下
            // （只挂简称自己名下还没有的，避免重复；之后按简称搜歌手/进歌手页都能直接命中）
            if (_artistAlias.Count > 0)
            {
                foreach (var kv in _artistAlias)
                {
                    var aliasKey = kv.Key;
                    var canonKey = kv.Value;
                    if (aliasKey.Length == 0 || canonKey.Length == 0 || aliasKey == canonKey) continue;
                    if (!_artistRows.TryGetValue(canonKey, out var canonRows) || canonRows.Count == 0) continue;
                    if (!_artistRows.TryGetValue(aliasKey, out var aliasRows))
                    {
                        _artistRows[aliasKey] = aliasRows = new List<Row>();
                    }
                    var have = new HashSet<string>(aliasRows.Select(RowId), StringComparer.Ordinal);
                    foreach (var r in canonRows)
                        if (have.Add(RowId(r))) aliasRows.Add(r);
                    aliasRows.Sort((x, y) => y.Heat.CompareTo(x.Heat));
                    if (string.IsNullOrEmpty(_artistNames.GetValueOrDefault(aliasKey, "")))
                        _artistNames[aliasKey] = _artistAliasDisplay.TryGetValue(aliasKey, out var dn) ? dn : aliasKey;
                }
            }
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
            // 歌手名命中分三档：整串等于 200 / 多歌手之一 180 / 艺名里包含（≥2 字）90。
            // 关键是歌名精确（100）必须高于「别人歌名里包含」的 90：否则《圆 (…利晴天…)》这种合唱里混着一个
            // 名字带「晴天」的歌手，会凭歌手分压过歌名精确的《晴天》。
            if (r.NA == first) score += 200;
            else if (HasPart(r, first)) score += 180;
            else if (first.Length >= 2 && r.NA.Contains(first, StringComparison.Ordinal)) score += 90;   // 艺名里包含（「邓紫棋」→ G.E.M.邓紫棋）
            else
            {
                // 歌名里带关键词的其他人的歌：精确 > 前缀 > 包含
                if (r.NT == first) score += 100;
                else if (r.NT.StartsWith(first, StringComparison.Ordinal)) score += 50;
                else if (r.NT.Contains(first, StringComparison.Ordinal)) score += 25;
                if (r.NA.Contains(first, StringComparison.Ordinal)) score += 15;
            }
            // 多词查询（歌手 + 歌名，如「周杰伦 晴天」）：后续词同样按歌名/歌手命中折半加分，保证先出点名那首
            for (int i = 1; i < tokens.Length; i++)
            {
                var t = tokens[i];
                bool own = ArtistHitText(r, t);
                if (!own)
                {
                    if (r.NT == t) score += 50;
                    else if (r.NT.StartsWith(t, StringComparison.Ordinal)) score += 25;
                    else if (r.NT.Contains(t, StringComparison.Ordinal)) score += 12;
                }
                if (r.NA == t) score += 30;
                else if (HasPart(r, t)) score += 22;
            }
            // 专辑名加分只在「歌名/歌手都没命中」时才算，否则「专辑名恰好等于歌名」的翻唱会凭这 4 分压过原唱（如《吻得太逼真》半吨兄弟压张敬轩）
            if (!r.NT.Contains(first, StringComparison.Ordinal) && !r.NA.Contains(first, StringComparison.Ordinal)
                && r.NL.Contains(first, StringComparison.Ordinal)) score += 4;
            if (r.NT.Contains("串烧") || r.NL.Contains("COVER合集") || r.NL.Contains("cover合集")) score -= 30;
            // 同分按热度降序的稳定排序已经由 SearchLocked 的 OrderByDescending 链保证（LINQ 是稳定排序），
            // 这里不再给 Live 行全局 +2：那会让在线兜底抓回的翻唱在同名同分时整体压过索引里的原唱。
            return score;
        }

        /// <summary>该 token 是否就是本行的歌手名（精确/多歌手之一/艺名里包含，至少 2 字）——
        /// 用于避免「歌手名」与「歌名含歌手名」重复加权</summary>
        private static bool ArtistHitText(Row r, string token)
            => token.Length >= 2 && (r.NA == token || HasPart(r, token));

        private static bool Match(string field, string token, string mode)
        {
            if (mode == "exact") return field == token;
            if (mode == "prefix") return field.StartsWith(token, StringComparison.Ordinal);
            return field.Contains(token, StringComparison.Ordinal);
        }

        /// <summary>搜的是一位歌手（某 token 与某首曲目的歌手名完全相等）</summary>
        private static bool IsArtistOfQuery(Row r, string[] tokens)
        {
            foreach (var t in tokens)
            {
                if (t.Length < 2) continue;
                if (r.NAParts == null || r.NAParts.Length == 0)
                {
                    if (r.NA == t) return true;
                }
                else
                {
                    foreach (var a in r.NAParts)
                        if (a.Length >= 2 && a == t) return true;
                }
            }
            return false;
        }

        private List<Row> SearchLocked(string[] tokens, string scope, string mode, int limit, int skip = 0,
            Dictionary<string, int> boost = null)
        {
            if (tokens.Length == 0) return new List<Row>();
            var scored = new List<(int Score, Row Row, int Heat, int ArtistHit)>();
            foreach (var r in _rows)
            {
                int s = Score(r, tokens, scope, mode);
                if (s >= 0) scored.Add((s, r, r.Heat + BoostOf(r, boost), IsArtistOfQuery(r, tokens) ? 1 : 0));
            }
            // 先按匹配分（精确 > 前缀 > 包含；歌手名本身 200 分，歌名精确 100 分）。
            // ArtistHit 只在**同分**时起作用（防止「五月天」被 S.H.E 的《五月天》抢位），
            // 不能整体优先——否则搜「晴天」时专辑/标题里带「晴天」的杂项会盖过歌名精确的《晴天》。
            return scored.OrderByDescending(x => x.Score).ThenByDescending(x => x.ArtistHit).ThenByDescending(x => x.Heat)
                .Skip(Math.Max(0, skip)).Take(limit).Select(x => x.Row).ToList();
        }

        /// <summary>实时排名加权：QQ 搜索结果里同名同歌手的条目前 20 名按名次加分（越大越靠前），用于纠正离线热度对同名翻唱的误判</summary>
        private static int BoostOf(Row r, Dictionary<string, int> boost)
        {
            if (boost == null || boost.Count == 0) return 0;
            int best = 0;
            if (r.NAParts == null || r.NAParts.Length == 0)
            {
                if (boost.TryGetValue(r.NT + "|" + r.NA, out int b0) && b0 > best) best = b0;
                return best;
            }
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
                            if (r.NAParts == null || r.NAParts.Length == 0)
                            {
                                if (r.NA.Length >= 2 && (name.Contains(r.NA) || r.NA.Contains(name))) artistOk = true;
                            }
                            else
                            {
                                foreach (var ap in r.NAParts)
                                {
                                    if (ap.Length >= 2 && (name.Contains(ap) || ap.Contains(name))) { artistOk = true; break; }
                                }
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
        private static readonly HttpClient RankHttp = new() { Timeout = TimeSpan.FromSeconds(1.2) };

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

        /* ================= 歌手按需补全 =================
         * 索引只对「歌手名单 / 榜单」覆盖到的人做了完整采集，长尾歌手常常只有 1~2 首
         * （例如只有一首上榜歌）。点开这类歌手的索引页时，按需从公开免登录专辑接口
         * 把她名下全部专辑的曲目拉回来，并入内存索引并沉淀到 index-fallback.txt：
         *   - 之后搜索/歌手页都直接命中，不用再联网；
         *   - 已补全过的歌手记在 index-artist-filled.txt（30 天内不重复抓）。 */
        private sealed class ArtistFillMark { public int Total; public DateTime At; }
        private sealed class ArtistFillResult
        {
            public int Added;
            public int Total;
            public bool Cached;
            public string SingerName = "";
            public string SingerPic = "";
            public string Error = "";
        }

        private readonly ConcurrentDictionary<string, ArtistFillMark> _artistFilled = new(StringComparer.Ordinal);
        private readonly ConcurrentDictionary<string, Task<ArtistFillResult>> _fillTasks = new(StringComparer.Ordinal);
        private readonly ConcurrentDictionary<string, string> _artistPics = new(StringComparer.Ordinal);
        private static readonly object FillFileLock = new();
        private static readonly HttpClient FillHttp = new() { Timeout = TimeSpan.FromSeconds(5) };
        private const string QqFcgCommon = "&g_tk=5381&loginUin=0&hostUin=0&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq&needNewCode=0";
        private const string QqUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
        // 歌手补全时的噪音剔除（伴奏/纯音乐/铃声/制作模板等衍生品），与主索引清洗口径一致
        private static readonly Regex FillNoiseRe = new(
            @"伴奏|纯音乐|instrumental|karaoke|和声伴奏|伴唱|off\s*vocal|acappella|铃声|片段|剪辑版|type\s*beat|prod\s*by",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);
        // 版本后缀：同名曲目里正式版优先（没有正式版才留一个 Live/Remix 版）
        private static readonly Regex FillVersionRe = new(
            @"[（(\[【]\s*(?:live|现场版|演唱会|音乐会|remix|mashup|cover|翻唱|伴奏|instrumental|demo|剪辑版|升调|降调|加速|减速|extended|radio\s*edit|acoustic|不插电|纯音乐|和声|无和声伴奏|stripped|piano\s*version)[^）)\]】]*[）)\]】]",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private void LoadArtistFilled()
        {
            try
            {
                if (!File.Exists(_artistFilledFile)) return;
                foreach (var line in File.ReadLines(_artistFilledFile, Encoding.UTF8))
                {
                    var p = line.Split('|');
                    if (p.Length < 3) continue;
                    var k = p[0].Trim();
                    if (k.Length == 0) continue;
                    if (!int.TryParse(p[1].Trim(), out int total)) continue;
                    if (!long.TryParse(p[2].Trim(), out long unix)) continue;
                    _artistFilled[k] = new ArtistFillMark
                    {
                        Total = total,
                        At = DateTimeOffset.FromUnixTimeSeconds(unix).UtcDateTime
                    };
                    if (p.Length > 3)
                    {
                        var pic = p[3].Trim();
                        if (pic.Length > 0) _artistPics[k] = pic;
                    }
                }
            }
            catch (Exception ex)
            {
                CzLog.Error("warn", "index", "读取歌手补全记录失败：" + ex.Message);
            }
        }

        private void AppendArtistFilled(string k, int total, string pic)
        {
            try
            {
                lock (FillFileLock)
                {
                    CzPaths.EnsureDir();
                    File.AppendAllText(_artistFilledFile,
                        k + "|" + total.ToString(CultureInfo.InvariantCulture) + "|"
                        + DateTimeOffset.UtcNow.ToUnixTimeSeconds().ToString(CultureInfo.InvariantCulture)
                        + "|" + (pic ?? "") + "\n",
                        new UTF8Encoding(false));
                }
            }
            catch (Exception ex)
            {
                CzLog.Error("warn", "index", "写入歌手补全记录失败：" + ex.Message);
            }
        }

        private static async Task<JsonObject> QqGetJsonAsync(string url)
        {
            try
            {
                using var req = new HttpRequestMessage(HttpMethod.Get, url);
                req.Headers.TryAddWithoutValidation("User-Agent", QqUa);
                req.Headers.TryAddWithoutValidation("Referer", "https://y.qq.com/");
                using var resp = await FillHttp.SendAsync(req).ConfigureAwait(false);
                if (!resp.IsSuccessStatusCode) return null;
                var txt = await resp.Content.ReadAsStringAsync().ConfigureAwait(false);
                return JsonNode.Parse(txt.Trim()) as JsonObject;
            }
            catch
            {
                return null;
            }
        }

        /// <summary>按歌手名在公开音源里找同名歌手（只认归一化后完全同名，避免张冠李戴）</summary>
        private static async Task<(string Id, string Name, string Pic)?> QqFindSingerAsync(string k, string name)
        {
            var j = await QqGetJsonAsync("https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key="
                + Uri.EscapeDataString(name) + "&format=json&inCharset=utf-8&outCharset=utf-8").ConfigureAwait(false);
            if (j?["data"]?["singer"]?["itemlist"] is not JsonArray list) return null;
            foreach (var node in list)
            {
                if (node is not JsonObject it) continue;
                var nm = it["name"]?.ToString() ?? "";
                if (Norm(nm) != k) continue;
                var id = it["id"]?.ToString() ?? "";
                if (id.Length == 0) continue;
                var pic = it["pic"]?.ToString() ?? "";
                if (pic.StartsWith("http://", StringComparison.Ordinal)) pic = "https://" + pic.Substring(7);
                return (id, nm, pic);
            }
            return null;
        }

        /// <summary>歌手名下全部专辑（最多 300 张，翻页拉取）</summary>
        private static async Task<List<(string Mid, string Name)>> QqSingerAlbumsAsync(string singerId)
        {
            var all = new List<(string, string)>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            for (int begin = 0; begin < 300; begin += 30)
            {
                var j = await QqGetJsonAsync("https://c.y.qq.com/v8/fcg-bin/fcg_v8_singer_album.fcg?format=json&singerid="
                    + Uri.EscapeDataString(singerId) + "&order=1&begin=" + begin + "&num=30" + QqFcgCommon).ConfigureAwait(false);
                var data = j?["data"];
                if (data == null || data["list"] is not JsonArray list || list.Count == 0) break;
                foreach (var node in list)
                {
                    if (node is not JsonObject a) continue;
                    var mid = a["albumMID"]?.ToString() ?? "";
                    if (mid.Length == 0 || !seen.Add(mid)) continue;
                    all.Add((mid, Clean(a["albumName"]?.ToString() ?? "")));
                }
                int total = 0;
                int.TryParse(data["total"]?.ToString(), out total);
                if (total <= 0 || begin + 30 >= total) break;
            }
            return all;
        }

        private static async Task<JsonArray> QqAlbumSongsAsync(string albumMid)
        {
            var j = await QqGetJsonAsync("https://c.y.qq.com/v8/fcg-bin/fcg_v8_album_info_cp.fcg?albummid="
                + Uri.EscapeDataString(albumMid) + "&format=json" + QqFcgCommon).ConfigureAwait(false);
            return j?["data"]?["list"] as JsonArray;
        }

        /// <summary>公开搜索前 20 条里「同名歌手」的曲目名次 → 折算热度，让新补进来的歌也能按热门排前面</summary>
        private static async Task<Dictionary<string, int>> QqArtistPopularAsync(string name, string k)
        {
            var map = new Dictionary<string, int>(StringComparer.Ordinal);
            var j = await QqGetJsonAsync("https://c.y.qq.com/soso/fcgi-bin/search_cp?w="
                + Uri.EscapeDataString(name) + "&format=json&n=20&p=1").ConfigureAwait(false);
            if (j?["data"]?["song"]?["list"] is not JsonArray list) return map;
            int rank = 0;
            foreach (var node in list)
            {
                if (node is JsonObject s)
                {
                    var tn = CatalogKeys.TitleNorm(StripHtml(s["songname"]?.ToString() ?? ""));
                    if (tn.Length > 0 && s["singer"] is JsonArray singers)
                    {
                        foreach (var sn in singers)
                        {
                            if (Norm(sn?["name"]?.ToString() ?? "") != k) continue;
                            if (!map.ContainsKey(tn)) map[tn] = Math.Max(600, 1600 - rank * 40);
                            break;
                        }
                    }
                }
                rank++;
            }
            return map;
        }

        private async Task<ArtistFillResult> FillArtistCoreAsync(string k, string name, bool force)
        {
            var result = new ArtistFillResult();
            if (!force && _artistFilled.TryGetValue(k, out var mark)
                && (DateTime.UtcNow - mark.At).TotalDays < 30)
            {
                result.Cached = true;
                lock (_lock)
                {
                    EnsureArtistIndexLocked();
                    if (_artistRows.TryGetValue(k, out var cur)) result.Total = cur.Count;
                }
                if (_artistPics.TryGetValue(k, out var pic0)) result.SingerPic = pic0;
                return result;
            }

            var singer = await QqFindSingerAsync(k, name).ConfigureAwait(false);
            // 1.20.12.0：用户写的是艺名的简称（「邓紫棋」而公开音源/索引里登记的是「G.E.M.邓紫棋」），
            // 精确同名找不到 → 退而取 smartbox 第一位全名包含查询词的歌手；
            // 同时把结果登记到用户写的那个简称的歌手反查表里，这样搜索/歌手页都能按简称找到她。
            bool isAlias = false;
            if (singer == null && name.Length >= 2)
            {
                static string StripDot(string s) => s.Replace(".", "").Replace("．", "");
                var qj = await QqGetJsonAsync("https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key="
                    + Uri.EscapeDataString(name) + "&format=json&inCharset=utf-8&outCharset=utf-8").ConfigureAwait(false);
                if (qj?["data"]?["singer"]?["itemlist"] is JsonArray sm)
                {
                    foreach (var node in sm)
                    {
                        if (node is not JsonObject it) continue;
                        var nm = it["name"]?.ToString() ?? "";
                        var id = it["id"]?.ToString() ?? "";
                        if (nm.Length == 0 || id.Length == 0) continue;
                        // 全名归一化后要包含查询词（忽略英文名里的点：「G.E.M.邓紫棋」也认「邓紫棋」）
                        if (Norm(nm).Contains(k, StringComparison.Ordinal) || StripDot(Norm(nm)).Contains(StripDot(k), StringComparison.Ordinal))
                        {
                            var pic2 = it["pic"]?.ToString() ?? "";
                            if (pic2.StartsWith("http://", StringComparison.Ordinal)) pic2 = "https://" + pic2.Substring(7);
                            singer = (id, nm, pic2);
                            isAlias = Norm(nm) != k;
                            break;
                        }
                    }
                }
            }
            if (singer == null)
            {
                result.Error = "公开音源里没有找到这位歌手";
                return result;
            }
            result.SingerName = singer.Value.Name;
            result.SingerPic = singer.Value.Pic;
            if (result.SingerPic.Length > 0) _artistPics[k] = result.SingerPic;

            var albums = await QqSingerAlbumsAsync(singer.Value.Id).ConfigureAwait(false);
            if (albums.Count == 0)
            {
                result.Error = "这位歌手在公开音源里没有可读取的专辑";
                return result;
            }
            // 简称别名：补全完成后把补进来的曲目也挂到「简称」这个歌手名下（歌手反查表 + artist-songs 能按简称找到）
            string singerNorm = Norm(singer.Value.Name);
            if (isAlias && k.Length > 0 && singerNorm.Length > 0)
            {
                lock (_lock)
                {
                    _artistAlias[k] = singerNorm;
                    _artistAliasDisplay[k] = name;
                    _artistBuilt = false;
                }
            }

            // 并发抓专辑曲目：6 路并发 + 总预算 8 秒，宁可少几首也不让页面干等
            var lists = new JsonArray[albums.Count];
            var sw = Stopwatch.StartNew();
            int next = -1;
            int workers = Math.Min(6, albums.Count);
            var tasks = new List<Task>(workers);
            for (int w = 0; w < workers; w++)
            {
                tasks.Add(Task.Run(async () =>
                {
                    while (true)
                    {
                        int i = Interlocked.Increment(ref next);
                        if (i >= albums.Count || sw.ElapsedMilliseconds > 8000) break;
                        lists[i] = await QqAlbumSongsAsync(albums[i].Mid).ConfigureAwait(false);
                    }
                }));
            }
            await Task.WhenAll(tasks).ConfigureAwait(false);

            var pop = await QqArtistPopularAsync(name, k).ConfigureAwait(false);

            var candidates = new List<Row>();
            var byTitle = new Dictionary<string, int>(StringComparer.Ordinal);
            var seenKeys = new HashSet<string>(StringComparer.Ordinal);
            for (int i = 0; i < albums.Count; i++)
            {
                var list = lists[i];
                if (list == null) continue;
                foreach (var node in list)
                {
                    if (node is not JsonObject s) continue;
                    var title = Clean(StripHtml(s["songname"]?.ToString() ?? s["songorig"]?.ToString() ?? ""));
                    if (title.Length == 0 || !Regex.IsMatch(title, @"[\p{L}\p{N}]")) continue;
                    if (FillNoiseRe.IsMatch(title)) continue;
                    int sec = 0;
                    int.TryParse(s["interval"]?.ToString(), out sec);
                    if (sec < 10 || sec > 3600) continue;
                    var names = new List<string>();
                    if (s["singer"] is JsonArray singers)
                    {
                        foreach (var sn in singers)
                        {
                            var nm = Clean(sn?["name"]?.ToString() ?? "");
                            if (nm.Length > 0) names.Add(nm);
                        }
                    }
                    if (names.Count == 0) continue;
                    bool mine = false;
                    foreach (var nm in names) if (Norm(nm) == k) { mine = true; break; }
                    if (!mine) continue;
                    var author = string.Join(" / ", names);
                    var album = Clean(s["albumname"]?.ToString() ?? "");
                    if (album.Length == 0) album = albums[i].Name;
                    int heat = 500;
                    var tn = CatalogKeys.TitleNorm(title);
                    if (tn.Length == 0) continue;
                    if (pop.TryGetValue(tn, out int ph) && ph > heat) heat = ph;
                    var line = string.Join('|', title, author, album,
                        sec.ToString(CultureInfo.InvariantCulture), heat.ToString(CultureInfo.InvariantCulture));
                    var row = Parse(line, true);
                    if (row == null) continue;
                    // 同一位歌手同名曲目只留一条：正式版优先，版本版仅在没有正式版时保留
                    if (byTitle.TryGetValue(tn, out int ci))
                    {
                        var kept = candidates[ci];
                        if (!FillVersionRe.IsMatch(title) && FillVersionRe.IsMatch(kept.Title)) candidates[ci] = row;
                        continue;
                    }
                    var key = row.NT + "|" + FirstPart(row);
                    if (!seenKeys.Add(key)) continue;
                    byTitle[tn] = candidates.Count;
                    candidates.Add(row);
                }
            }

            var addedRows = new List<Row>();
            int total = 0;
            lock (_lock)
            {
                foreach (var row in candidates)
                {
                    bool exists;
                    if (row.NAParts == null || row.NAParts.Length == 0)
                    {
                        exists = _keys.Contains(row.NT + "|" + row.NA);
                    }
                    else
                    {
                        exists = false;
                        foreach (var a in row.NAParts)
                        {
                            if (_keys.Contains(row.NT + "|" + a)) { exists = true; break; }
                        }
                    }
                    if (exists) continue;
                    if (AddLocked(row)) addedRows.Add(row);
                }
                if (addedRows.Count > 0)
                {
                    _artistBuilt = false;
                    _artistRows.Clear();
                    _artistNames.Clear();
                    _idBuilt = false;
                    _byId.Clear();
                }
                // 简称别名：补全完成后的「别名 → 全名」映射交给 EnsureArtistIndexLocked 统一挂到反查表
                if (isAlias && k.Length > 0 && singerNorm.Length > 0) _artistAlias[k] = singerNorm;
                EnsureArtistIndexLocked();
                if (_artistRows.TryGetValue(k, out var cur)) total = cur.Count;
            }
            if (addedRows.Count > 0)
            {
                // 落盘只写非噪音曲目（伴奏/纯音乐/铃声/片段等不进 fallback 沉淀，避免下次启动读回来）
                var clean = addedRows.Where(r => !FillNoiseRe.IsMatch(r.Title)).ToList();
                if (clean.Count > 0) PersistFallback(clean);
            }

            result.Added = addedRows.Count;
            result.Total = total;
            _artistFilled[k] = new ArtistFillMark { Total = total, At = DateTime.UtcNow };
            AppendArtistFilled(k, total, result.SingerPic);
            return result;
        }

        private Task<ArtistFillResult> FillArtistAsync(string k, string name, bool force)
        {
            var task = _fillTasks.GetOrAdd(k, _ => FillArtistCoreAsync(k, name, force));
            return AwaitFillAsync(k, task);
        }

        private async Task<ArtistFillResult> AwaitFillAsync(string k, Task<ArtistFillResult> task)
        {
            try
            {
                return await task.ConfigureAwait(false);
            }
            finally
            {
                _fillTasks.TryRemove(new KeyValuePair<string, Task<ArtistFillResult>>(k, task));
            }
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
                        ["loading"] = _loading,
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
                    var key = top.NT + "|" + FirstPart(top);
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
                        {
                            if (r.NAParts == null || r.NAParts.Length == 0) seenLocal.Add(r.NT + "|" + r.NA);
                            else foreach (var a in r.NAParts) seenLocal.Add(r.NT + "|" + a);
                        }
                        foreach (var batch in live)
                        {
                            foreach (var r in batch)
                            {
                                liveCount++;
                                var key = r.NT + "|" + FirstPart(r);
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
            if (sub == "artist-fill")
            {
                var name = req.Q("name", "").Trim();
                var k = Norm(name);
                if (k.Length == 0)
                {
                    res.SetJson(new JsonObject
                    {
                        ["ok"] = false, ["code"] = -1, ["message"] = "缺少歌手名"
                    }.ToJsonString(JsonOpts));
                    return true;
                }
                var force = req.Q("force", "0") == "1";
                ArtistFillResult fr;
                try
                {
                    fr = await FillArtistAsync(k, name, force).ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    CzLog.Error("warn", "index", "歌手补全失败：" + name + "：" + ex.Message);
                    fr = new ArtistFillResult { Error = ex.Message };
                }
                if (fr.Error.Length > 0 && fr.Total == 0 && fr.Added == 0)
                {
                    res.SetJson(new JsonObject
                    {
                        ["ok"] = false, ["code"] = -1,
                        ["message"] = fr.Error, ["name"] = name, ["added"] = 0
                    }.ToJsonString(JsonOpts));
                    return true;
                }
                res.SetJson(new JsonObject
                {
                    ["ok"] = true, ["code"] = 0,
                    ["name"] = name,
                    ["singerName"] = fr.SingerName,
                    ["cover"] = fr.SingerPic,
                    ["added"] = fr.Added,
                    ["total"] = fr.Total,
                    ["cached"] = fr.Cached,
                    ["message"] = fr.Error
                }.ToJsonString(JsonOpts));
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
                    var pic = _artistPics.TryGetValue(Norm(name), out var pc) ? pc : "";
                    res.SetJson(new JsonObject
                    {
                        ["ok"] = true, ["code"] = 0,
                        ["id"] = name, ["name"] = disp,
                        ["cover"] = pic,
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
