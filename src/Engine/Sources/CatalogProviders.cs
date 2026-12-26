using System;
using System.Collections.Generic;
using System.Net;
using System.Net.Http;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;

namespace OrangeJuiceMusic.Engine.Sources
{
    /// <summary>
    /// 免登录的开放音乐数据源。
    ///
    /// 2026-12 实测可用性（本机网络）：
    ///   · iTunes Search / Lookup（台湾区，中文曲库最全，封面/时长/BPM 完备）—— 稳定、无需 key
    ///   · Apple 榜单 RSS（rss.marketingtools.apple.com，需带浏览器 UA）—— 稳定、无需 key
    ///   · MusicBrainz（标签/流派，限 1 次/秒，偶尔 503 要重试）—— 可作可选补全
    ///   · Last.fm（相似歌手/标签，需要用户自己申请免费 api_key）—— 可选，没有 key 就跳过
    /// Deezer 在本机网络不可达（连接超时），不用它当依赖。
    /// </summary>
    internal sealed class CatalogProviders
    {
        private static readonly HttpClient Http = CreateClient();

        private static readonly SemaphoreSlim MbGate = new(1, 1);
        private static long _lastMbMs;

        private const string BrowserUa =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
        private const string MbUa = "OrangeJuiceMusic/1.12 (https://github.com/huazhuangwuhui/orange-music)";

        private static HttpClient CreateClient()
        {
            var handler = new SocketsHttpHandler
            {
                AllowAutoRedirect = true,
                AutomaticDecompression = DecompressionMethods.All,
                ConnectTimeout = TimeSpan.FromSeconds(10),
                PooledConnectionLifetime = TimeSpan.FromMinutes(5),
                UseProxy = false
            };
            return new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(18) };
        }

        private static async Task<JsonNode> GetJsonAsync(string url, string ua, string referer = null)
        {
            try
            {
                using var req = new HttpRequestMessage(HttpMethod.Get, url);
                req.Headers.TryAddWithoutValidation("User-Agent", ua);
                req.Headers.TryAddWithoutValidation("Accept", "application/json,text/json,*/*");
                req.Headers.TryAddWithoutValidation("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8");
                if (!string.IsNullOrEmpty(referer)) req.Headers.TryAddWithoutValidation("Referer", referer);
                using var res = await Http.SendAsync(req);
                if (!res.IsSuccessStatusCode) return null;
                var text = await res.Content.ReadAsStringAsync();
                if (string.IsNullOrWhiteSpace(text)) return null;
                try { return JsonNode.Parse(text); } catch { return null; }
            }
            catch { return null; }
        }

        /* ==================== iTunes ==================== */

        private static string UpSize(string art)
        {
            if (string.IsNullOrEmpty(art)) return "";
            return art.Replace("100x100bb", "300x300bb").Replace("100x100-75", "300x300-75");
        }

        public static string ArtworkOf(JsonNode item)
        {
            var u = J.Str(item, "artworkUrl100");
            if (u.Length == 0) u = J.Str(item, "artworkUrl60");
            return UpSize(u);
        }

        /// <summary>搜索歌手。region 默认台湾区（简繁中文、港台国语曲库最全）。</summary>
        public static async Task<JsonArray> SearchArtistsAsync(string term, int limit = 6, string region = "tw")
        {
            var url = "https://itunes.apple.com/search?term=" + Uri.EscapeDataString(term ?? "")
                      + "&media=music&entity=musicArtist&limit=" + limit + "&country=" + region;
            var j = await GetJsonAsync(url, BrowserUa);
            return J.At(j, "results") as JsonArray ?? new JsonArray();
        }

        /// <summary>搜索歌曲（iTunes 中国区 song 搜索为空，实测用台湾区正常）。</summary>
        public static async Task<JsonArray> SearchSongsAsync(string term, int limit = 25, string region = "tw")
        {
            var url = "https://itunes.apple.com/search?term=" + Uri.EscapeDataString(term ?? "")
                      + "&media=music&entity=song&limit=" + limit + "&country=" + region;
            var j = await GetJsonAsync(url, BrowserUa);
            return J.At(j, "results") as JsonArray ?? new JsonArray();
        }

        /// <summary>按 Apple 歌手 ID 取该歌手的歌（通常按热度排序，中文区最稳的取热歌方式）。</summary>
        public static async Task<JsonArray> LookupArtistSongsAsync(string artistId, int limit = 50, string region = "tw")
        {
            var url = "https://itunes.apple.com/lookup?id=" + Uri.EscapeDataString(artistId ?? "")
                      + "&entity=song&limit=" + limit + "&country=" + region;
            var j = await GetJsonAsync(url, BrowserUa);
            var arr = J.At(j, "results") as JsonArray;
            var outArr = new JsonArray();
            if (arr == null) return outArr;
            foreach (var it in arr)
            {
                // lookup 的第一条通常是歌手本身，过滤掉没有 trackName 的项
                if (J.Str(it, "wrapperType") == "artist") continue;
                if (J.Str(it, "trackName").Length == 0) continue;
                outArr.Add(it.DeepClone());   // 原节点还挂在 results 上，必须深拷贝
            }
            return outArr;
        }

        /* ==================== 中文榜单 ==================== */

        private static async Task<JsonNode> PostFormJsonAsync(string url, string form, string ua, string referer)
        {
            try
            {
                using var req = new HttpRequestMessage(HttpMethod.Post, url);
                req.Headers.TryAddWithoutValidation("User-Agent", ua);
                req.Headers.TryAddWithoutValidation("Accept", "application/json,text/json,*/*");
                if (!string.IsNullOrEmpty(referer)) req.Headers.TryAddWithoutValidation("Referer", referer);
                req.Content = new StringContent(form, System.Text.Encoding.UTF8, "application/x-www-form-urlencoded");
                using var res = await Http.SendAsync(req);
                if (!res.IsSuccessStatusCode) return null;
                var text = await res.Content.ReadAsStringAsync();
                if (string.IsNullOrWhiteSpace(text)) return null;
                try { return JsonNode.Parse(text); } catch { return null; }
            }
            catch { return null; }
        }

        /// <summary>
        /// 取中文主流音乐榜单的曲目（公开榜单页的免登录接口）。
        /// 返回 track 数组：每项含 name / ar[].name / al.name / al.picUrl / dt(毫秒)。
        /// 只取元数据，播放仍走公开音源匹配，不依赖任何账号。
        /// 注意：有些榜单的 playlist.tracks 只给前 10 首，完整顺序在 playlist.trackIds 里，
        /// 缺的部分用歌曲详情接口分批补齐。
        /// </summary>
        public static async Task<JsonArray> ChartTracksAsync(string chartId, int limit = 100)
        {
            var url = "https://music.163.com/api/v6/playlist/detail?id=" + Uri.EscapeDataString(chartId ?? "") + "&n=" + limit;
            var j = await GetJsonAsync(url, BrowserUa, "https://music.163.com/");
            var tracks = J.At(j, "playlist.tracks") as JsonArray;
            var trackIds = J.At(j, "playlist.trackIds") as JsonArray;
            var outArr = new JsonArray();
            var seen = new HashSet<long>();

            void AddTrack(JsonNode t)
            {
                if (t == null || J.Str(t, "name").Length == 0) return;
                var id = J.Num(t, "id", 0);
                if (id > 0 && !seen.Add(id)) return;
                outArr.Add(t.DeepClone());   // 原节点还挂在别的 JSON 上，必须深拷贝
            }

            if (tracks != null)
                foreach (var t in tracks)
                {
                    if (outArr.Count >= limit) break;
                    AddTrack(t);
                }

            if (outArr.Count < limit && trackIds != null)
            {
                var missing = new List<long>();
                foreach (var ti in trackIds)
                {
                    var id = J.Num(ti, "id", 0);
                    if (id <= 0 || seen.Contains(id)) continue;
                    missing.Add(id);
                    if (missing.Count >= limit - outArr.Count) break;
                }
                for (int i = 0; i < missing.Count; i += 100)
                {
                    var batch = missing.GetRange(i, Math.Min(100, missing.Count - i));
                    var idsJson = new System.Text.StringBuilder("[");
                    for (int k = 0; k < batch.Count; k++)
                    {
                        if (k > 0) idsJson.Append(',');
                        idsJson.Append("{\"id\":").Append(batch[k]).Append('}');
                    }
                    idsJson.Append(']');
                    var form = "c=" + Uri.EscapeDataString(idsJson.ToString());
                    var pj = await PostFormJsonAsync("https://music.163.com/api/v3/song/detail", form, BrowserUa, "https://music.163.com/");
                    var songs = J.At(pj, "songs") as JsonArray;
                    if (songs == null) continue;
                    var byId = new Dictionary<long, JsonNode>();
                    foreach (var s in songs) byId[J.Num(s, "id", 0)] = s;
                    foreach (var want in batch)
                    {
                        if (outArr.Count >= limit) break;
                        if (byId.TryGetValue(want, out var s)) AddTrack(s);
                    }
                }
            }
            return outArr;
        }

        /* ==================== Apple 榜单 RSS ==================== */

        /// <summary>
        /// 某国 Apple Music「最多播放」歌曲榜。返回 feed.results（含 artistName / name / artworkUrl100 / releaseDate）。
        /// 必须带浏览器 UA，否则部分节点 403。
        /// </summary>
        public static async Task<JsonArray> TopSongsAsync(string region = "cn", int limit = 50)
        {
            var url = "https://rss.marketingtools.apple.com/api/v2/" + region + "/music/most-played/" + limit + "/songs.json";
            var j = await GetJsonAsync(url, BrowserUa);
            return J.At(j, "feed.results") as JsonArray ?? new JsonArray();
        }

        /* ==================== MusicBrainz（可选补全） ==================== */

        /// <summary>查 MusicBrainz 歌手；返回 { id, name, country, type, tags:[...] }，失败返回 null。</summary>
        public static async Task<JsonObject> MusicBrainzArtistAsync(string name)
        {
            if (string.IsNullOrWhiteSpace(name)) return null;
            await MbGate.WaitAsync();
            try
            {
                for (int attempt = 0; attempt < 2; attempt++)
                {
                    var wait = 1100 - (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - _lastMbMs);
                    if (wait > 0) await Task.Delay((int)wait);
                    _lastMbMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

                    var url = "https://musicbrainz.org/ws/2/artist?query=" + Uri.EscapeDataString("artist:\"" + name + "\"")
                              + "&fmt=json&limit=3";
                    var j = await GetJsonAsync(url, MbUa);
                    if (j == null) continue;
                    var artists = J.At(j, "artists") as JsonArray;
                    if (artists == null || artists.Count == 0) return null;
                    foreach (var a in artists)
                    {
                        if (J.Str(a, "name").Length == 0) continue;
                        var o = new JsonObject
                        {
                            ["id"] = J.Str(a, "id"),
                            ["name"] = J.Str(a, "name"),
                            ["country"] = J.Str(a, "country"),
                            ["type"] = J.Str(a, "type")
                        };
                        var tags = new JsonArray();
                        if (J.At(a, "tags") is JsonArray ta)
                        {
                            int n = 0;
                            foreach (var t in ta)
                            {
                                var tn = J.Str(t, "name");
                                if (tn.Length == 0) continue;
                                tags.Add(tn);
                                if (++n >= 8) break;
                            }
                        }
                        o["tags"] = tags;
                        return o;
                    }
                    return null;
                }
            }
            catch { }
            finally { MbGate.Release(); }
            return null;
        }

        /* ==================== Last.fm（可选：需用户自备免费 api_key） ==================== */

        /// <summary>Last.fm 相似歌手。没有 api_key 直接返回空。</summary>
        public static async Task<List<(string name, double match)>> LastFmSimilarAsync(string artist, string apiKey)
        {
            var outList = new List<(string, double)>();
            if (string.IsNullOrWhiteSpace(apiKey) || string.IsNullOrWhiteSpace(artist)) return outList;
            try
            {
                var url = "https://ws.audioscrobbler.com/2.0/?method=artist.getSimilar&artist=" + Uri.EscapeDataString(artist)
                          + "&api_key=" + Uri.EscapeDataString(apiKey) + "&format=json&limit=12";
                var j = await GetJsonAsync(url, BrowserUa);
                if (J.At(j, "similartists.artist") is JsonArray arr)
                {
                    foreach (var a in arr)
                    {
                        var n = J.Str(a, "name");
                        if (n.Length == 0) continue;
                        double.TryParse(J.Str(a, "match"), out var m);
                        outList.Add((n, m <= 0 ? 0.5 : m));
                    }
                }
            }
            catch { }
            return outList;
        }

        public static async Task<List<string>> LastFmTagsAsync(string artist, string apiKey)
        {
            var tags = new List<string>();
            if (string.IsNullOrWhiteSpace(apiKey) || string.IsNullOrWhiteSpace(artist)) return tags;
            try
            {
                var url = "https://ws.audioscrobbler.com/2.0/?method=artist.getTopTags&artist=" + Uri.EscapeDataString(artist)
                          + "&api_key=" + Uri.EscapeDataString(apiKey) + "&format=json&limit=8";
                var j = await GetJsonAsync(url, BrowserUa);
                if (J.At(j, "toptags.tag") is JsonArray arr)
                {
                    foreach (var t in arr)
                    {
                        var n = J.Str(t, "name");
                        if (n.Length > 0) tags.Add(n);
                    }
                }
            }
            catch { }
            return tags;
        }
    }
}
