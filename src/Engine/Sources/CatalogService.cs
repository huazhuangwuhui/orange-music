using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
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
    /// 本地曲库与推荐服务（/api/catalog/*）。
    ///
    /// 目标：推荐 / 歌单 / 歌手 三块能力不再绑在 QQ/网易云登录态上。
    ///   · 元数据来自免登录开放接口，全部落 data/catalog.json 本地缓存；
    ///   · 推荐算法基于本地播放行为（library.json）+ 曲库热度 + 曲风相近 + 探索随机；
    ///   · 平台登录只用于「同步我自己的歌单/收藏」，过期也不影响曲库与推荐可用。
    /// </summary>
    internal sealed class CatalogService : ICzSource
    {
        private readonly string _file;
        private readonly Func<string> _baseUrl;
        private readonly object _lock = new();
        private readonly object _syncLock = new();
        private CatalogData _data = new();
        private readonly Dictionary<string, string> _trackByKey = new(StringComparer.Ordinal);
        private readonly Dictionary<string, string> _artistByKey = new(StringComparer.Ordinal);
        /// <summary>正在联网补全曲目的歌手 ID（防止并发重复请求）</summary>
        private readonly HashSet<string> _expanding = new(StringComparer.Ordinal);
        private Task<JsonObject> _syncTask;

        private static readonly JsonSerializerOptions JsonOpts = new()
        {
            WriteIndented = false,
            Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
        };

        private const long SyncIntervalMs = 6 * 3600 * 1000L;
        private const long PlaylistIntervalMs = 12 * 3600 * 1000L;
        /// <summary>同步时选出的常听种子歌手数量（每位歌手热身 100 首）</summary>
        private const int SeedArtistCount = 20;
        /// <summary>每位歌手最多保存的曲目数（iTunes lookup 一次最多可取 200 首）</summary>
        private const int ArtistTrackCap = 200;
        /// <summary>整个曲库的软上限：防止无限增长（只限制新增，已有曲目仍可更新）</summary>
        private const int MaxTracks = 50000;

        public CatalogService(Func<string> baseUrl = null)
        {
            _file = Path.Combine(CzPaths.DataDir, "catalog.json");
            _baseUrl = baseUrl ?? (() => "");
            Load();
        }

        private static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        /* ==================== 持久化 ==================== */

        private void Load()
        {
            try
            {
                if (File.Exists(_file))
                {
                    var d = JsonSerializer.Deserialize<CatalogData>(File.ReadAllText(_file, Encoding.UTF8));
                    if (d != null) _data = d;
                }
            }
            catch (Exception ex)
            {
                CzLog.Error("warn", "catalog", "读取 catalog.json 失败，使用空曲库：" + ex.Message);
                _data = new CatalogData();
            }
            _data.Tracks ??= new();
            _data.Artists ??= new();
            _data.Playlists ??= new();
            _data.Shown ??= new();
            // v2：默认榜单描述去掉第三方品牌名（只写「公开榜单快照」），旧缓存加载时顺手迁移
            if (_data.Version < 2)
            {
                if (_data.Playlists.TryGetValue("pl-cn-hot", out var pcn) && pcn != null)
                    pcn.Desc = "公开榜单快照 · 华语地区最多播放 · 不依赖账号登录";
                if (_data.Playlists.TryGetValue("pl-global-hot", out var pgl) && pgl != null)
                    pgl.Desc = "公开榜单快照 · 欧美地区最多播放";
                _data.Version = 2;
            }
            RebuildIndexes();
        }

        private void RebuildIndexes()
        {
            lock (_lock)
            {
                _trackByKey.Clear();
                _artistByKey.Clear();
                foreach (var kv in _data.Tracks)
                {
                    if (kv.Value == null) continue;
                    var key = string.IsNullOrEmpty(kv.Value.Key)
                        ? CatalogKeys.TrackKey(kv.Value.Title, kv.Value.Artist) : kv.Value.Key;
                    _trackByKey[key] = kv.Key;
                }
                foreach (var kv in _data.Artists)
                {
                    var a = kv.Value;
                    if (a == null) continue;
                    if (!string.IsNullOrEmpty(a.Key)) _artistByKey[a.Key] = kv.Key;
                    var nk = CatalogKeys.ArtistKey(a.Name);
                    if (nk.Length > 0) _artistByKey[nk] = kv.Key;
                }
            }
        }

        private void Save()
        {
            lock (_lock)
            {
                try
                {
                    CzPaths.EnsureDir();
                    _data.UpdatedAt = NowMs();
                    var tmp = _file + ".tmp";
                    File.WriteAllText(tmp, JsonSerializer.Serialize(_data, JsonOpts), Encoding.UTF8);
                    File.Move(tmp, _file, true);
                }
                catch (Exception ex)
                {
                    CzLog.Error("warn", "catalog", "保存 catalog.json 失败：" + ex.Message);
                }
            }
        }

        /* ==================== 基础 Upsert ==================== */

        private CatalogTrack UpsertTrack(string title, string artist, Action<CatalogTrack> fill = null)
        {
            title = CatalogKeys.ToSimp((title ?? "").Trim());
            artist = CatalogKeys.ToSimp((artist ?? "").Trim());
            if (title.Length == 0 || artist.Length == 0) return null;
            var key = CatalogKeys.TrackKey(title, artist);
            if (key.StartsWith("|", StringComparison.Ordinal)) return null;

            lock (_lock)
            {
                if (!_trackByKey.TryGetValue(key, out var id) || !_data.Tracks.ContainsKey(id))
                {
                    if (_data.Tracks.Count >= MaxTracks) return null;   // 曲库达到软上限后不再新增
                    id = CatalogKeys.TrackId(title, artist);
                    // 极端情况下 hash 撞了但 key 不同：追加以保证不覆盖
                    if (_data.Tracks.ContainsKey(id) && _data.Tracks[id].Key != key)
                        id = id + "-" + CatalogKeys.Hash(key, 4);
                    _data.Tracks[id] = new CatalogTrack
                    {
                        Id = id,
                        Key = key,
                        Title = title,
                        Artist = artist,
                        CreatedAt = NowMs()
                    };
                    _trackByKey[key] = id;
                }
                var tr = _data.Tracks[id];
                fill?.Invoke(tr);
                if (tr.DurationMs < 0) tr.DurationMs = 0;
                if (string.IsNullOrEmpty(tr.ArtistId)) tr.ArtistId = CatalogKeys.ArtistId(tr.Artist);
                return tr;
            }
        }

        private CatalogArtist UpsertArtist(string name)
        {
            name = CatalogKeys.ToSimp((name ?? "").Trim());
            var key = CatalogKeys.ArtistKey(name);
            lock (_lock)
            {
                if (_artistByKey.TryGetValue(key, out var id) && _data.Artists.TryGetValue(id, out var exist))
                    return exist;
                id = CatalogKeys.ArtistId(name);
                if (_data.Artists.ContainsKey(id) && _data.Artists[id].Key != key)
                    id = id + "-" + CatalogKeys.Hash(key, 4);
                var a = new CatalogArtist
                {
                    Id = id,
                    Key = key,
                    Name = name,
                    UpdatedAt = NowMs()
                };
                _data.Artists[id] = a;
                _artistByKey[key] = id;
                return a;
            }
        }

        private static void ApplyItunesFields(CatalogTrack t, JsonNode item, string source)
        {
            if (t == null || item == null) return;
            var album = J.Str(item, "collectionName");
            if (album.Length > 0) t.Album = CatalogKeys.ToSimp(album);
            var art = CatalogProviders.ArtworkOf(item);
            if (art.Length > 0) t.Artwork = art;
            var dur = J.Num(item, "trackTimeMillis", 0);
            if (dur > 0) t.DurationMs = dur;
            var pv = J.Str(item, "previewUrl");
            if (pv.Length > 0) t.PreviewUrl = pv;
            var rd = J.Str(item, "releaseDate");
            if (rd.Length >= 10) t.ReleaseDate = rd.Substring(0, 10);
            var g = J.Str(item, "primaryGenreName");
            if (g.Length > 0) t.Genre = CatalogKeys.ToSimp(g);
            if (string.IsNullOrEmpty(t.Source)) t.Source = source;
        }

        private static string SecStr(long sec)
        {
            if (sec < 0) sec = 0;
            return (sec / 60).ToString("00", CultureInfo.InvariantCulture) + ":" + (sec % 60).ToString("00", CultureInfo.InvariantCulture);
        }

        private JsonObject MapTrackSong(CatalogTrack t, string reason = null, double? score = null)
        {
            if (t == null) return null;
            var durSec = t.DurationMs > 0 ? t.DurationMs / 1000 : 0;
            var o = new JsonObject
            {
                ["id"] = t.Id,
                ["title"] = t.Title,
                ["author"] = t.Artist,
                ["pic"] = t.Artwork ?? "",
                ["album"] = t.Album ?? "",
                ["durationMs"] = t.DurationMs,
                ["durationSec"] = durSec,
                ["duration"] = durSec > 0 ? SecStr(durSec) : "",
                ["source"] = "catalog",
                ["originSource"] = "catalog"
            };
            if (!string.IsNullOrEmpty(reason)) o["_reason"] = reason;
            if (score.HasValue) o["_score"] = Math.Round(score.Value, 3);
            return o;
        }

        /* ==================== 路由 ==================== */

        public async Task<bool> HandleAsync(CzRequest req, string path, CzResponse res)
        {
            if (!path.StartsWith("/api/catalog/", StringComparison.Ordinal)) return false;
            var sub = path.Substring("/api/catalog/".Length);
            switch (sub)
            {
                case "status":
                    res.SetJson(StatusJson(true));
                    return true;

                case "sync":
                {
                    var force = IsTrue(req.Q("force"));
                    var wait = IsTrue(req.Q("wait"));
                    if (wait) res.SetJson(await SyncAsync(force));
                    else
                    {
                        var t = SyncAsync(force);
                        res.SetJson(new JsonObject { ["ok"] = true, ["started"] = true, ["syncing"] = !t.IsCompleted });
                    }
                    return true;
                }

                case "search":
                    res.SetJson(await SearchAsync(req.Q("type", "song"), req.Q("keyword", ""), req.QInt("page", 1), req.QInt("n", 20), req.Q("ensure", "0") == "1"));
                    return true;

                case "artist":
                    res.SetJson(await ArtistAsync(req.Q("id", "")));
                    return true;

                case "artist-songs":
                    res.SetJson(await ArtistSongsAsync(req.Q("id", "")));
                    return true;

                case "playlists":
                    res.SetJson(PlaylistsJson());
                    return true;

                case "playlist":
                    res.SetJson(PlaylistJson(req.Q("id", "")));
                    return true;

                case "recommend":
                    res.SetJson(await RecommendAsync(req.QInt("n", 30), IsTrue(req.Q("force"))));
                    return true;
            }
            return false;
        }

        private static bool IsTrue(string s) => s == "1" || string.Equals(s, "true", StringComparison.OrdinalIgnoreCase);

        public JsonObject StatusJson(bool withCode = false)
        {
            bool syncing;
            lock (_syncLock) syncing = _syncTask != null && !_syncTask.IsCompleted;
            lock (_lock)
            {
                var o = new JsonObject
                {
                    ["tracks"] = _data.Tracks.Count,
                    ["artists"] = _data.Artists.Count,
                    ["playlists"] = _data.Playlists.Count,
                    ["lastSync"] = _data.LastSync,
                    ["playlistsAt"] = _data.PlaylistsAt,
                    ["syncing"] = syncing,
                    ["ready"] = _data.Tracks.Count >= 20 && _data.Playlists.Count >= 2
                };
                if (withCode) o["code"] = 0;
                return o;
            }
        }

        /* ==================== 同步 ==================== */

        /// <summary>启动 / 首次访问时调用：曲库为空或过期就在后台同步（不阻塞请求）</summary>
        public void EnsureSync()
        {
            bool stale;
            lock (_lock)
            {
                stale = _data.LastSync == 0
                        || _data.Tracks.Count < 20
                        || _data.Playlists.Count < 2
                        || _data.Version < CatalogData.CurrentVersion
                        || NowMs() - _data.LastSync > SyncIntervalMs;
            }
            if (stale) { _ = SyncAsync(false); }
        }

        public Task<JsonObject> SyncAsync(bool force)
        {
            lock (_syncLock)
            {
                if (_syncTask != null && !_syncTask.IsCompleted) return _syncTask;
                _syncTask = Task.Run(() => RunSyncAsync(force));
                return _syncTask;
            }
        }

        private async Task<JsonObject> RunSyncAsync(bool force)
        {
            try
            {
                bool versionUpgrade;
                lock (_lock) versionUpgrade = _data.Version < CatalogData.CurrentVersion;
                await EnsurePlaylistsAsync(force || versionUpgrade);

                var lastFmKey = ReadLastFmKey();
                var seeds = LoadSeedArtists();
                for (int i = 0; i < seeds.Count; i++)
                {
                    await SyncArtistAsync(seeds[i], enrichMb: i < 4, lastFmKey: lastFmKey, syncSimilar: i < 2);
                }

                lock (_lock)
                {
                    _data.LastSync = NowMs();
                    _data.Version = CatalogData.CurrentVersion;
                }
                Save();
                return StatusJson(true);
            }
            catch (Exception ex)
            {
                CzLog.Error("warn", "catalog", "曲库同步失败：" + ex.Message, ex.StackTrace);
                return new JsonObject { ["code"] = -1, ["message"] = "曲库同步失败：" + ex.Message };
            }
        }

        /// <summary>
        /// 手机端用户数据真源在 files/store/cz_library.json（window.czStore 写，字段与 PC 一致），
        /// 优先读它；手机端 data/library.json 只存 dailyRec 等杂项，读错了画像必为空。
        /// </summary>
        private static string ProfileFile()
        {
            try
            {
                var parent = Path.GetDirectoryName(CzPaths.DataDir);
                if (!string.IsNullOrEmpty(parent))
                {
                    var store = Path.Combine(parent, "store", "cz_library.json");
                    if (File.Exists(store)) return store;
                }
            }
            catch { }
            return CzPaths.LibraryFile;
        }

        private static JsonNode ReadLibraryNode()
        {
            try
            {
                var f = ProfileFile();
                if (File.Exists(f)) return JsonNode.Parse(File.ReadAllText(f, Encoding.UTF8));
                // store 里还没有（刚装好 / 还没写过）：退回 data/library.json
                var fb = CzPaths.LibraryFile;
                if (!string.Equals(f, fb, StringComparison.OrdinalIgnoreCase) && File.Exists(fb))
                    return JsonNode.Parse(File.ReadAllText(fb, Encoding.UTF8));
            }
            catch { }
            return null;
        }

        private static string ReadLastFmKey() => J.Str(ReadLibraryNode(), "settings.catalogLastfmKey").Trim();

        /* ==================== 种子歌手 ==================== */

        private static List<string> LoadSeedArtists(int max = SeedArtistCount)
        {
            var lib = ReadLibraryNode();
            if (lib == null) return new List<string>();
            var weights = new Dictionary<string, double>(StringComparer.Ordinal);
            var names = new Dictionary<string, string>(StringComparer.Ordinal);
            void Add(string artist, double w)
            {
                foreach (var part in CatalogKeys.ArtistParts(artist))
                {
                    var k = CatalogKeys.Loose(part);
                    if (k.Length == 0) continue;
                    weights[k] = weights.TryGetValue(k, out var old) ? old + w : w;
                    if (!names.ContainsKey(k)) names[k] = part;
                }
            }
            void Collect(JsonNode song, double w)
            {
                if (song == null) return;
                Add(J.Str(song, "author"), w);
            }

            if (J.At(lib, "favorites") is JsonArray favs)
                foreach (var s in favs) Collect(s, 3.0);
            if (J.At(lib, "history") is JsonArray hist)
            {
                int n = hist.Count;
                for (int i = 0; i < n; i++)
                {
                    var pos = 1.0 - (double)i / Math.Max(20, n);
                    Collect(hist[i], 0.9 * Math.Max(0.2, pos));
                }
            }
            if (J.At(lib, "playlists") is JsonArray pls)
            {
                foreach (var p in pls)
                {
                    if (J.At(p, "songs") is JsonArray songs)
                        foreach (var s in songs) Collect(s, 0.35);
                }
            }
            // behavior：完播/跳过加权（用收藏+历史+歌单里的歌 id 映射）
            var byId = new Dictionary<string, JsonNode>(StringComparer.Ordinal);
            void MapSongs(JsonNode song)
            {
                if (song == null) return;
                var id = J.Str(song, "id");
                if (id.Length > 0) byId[id] = song;
            }
            if (J.At(lib, "favorites") is JsonArray f2) foreach (var s in f2) MapSongs(s);
            if (J.At(lib, "history") is JsonArray h2) foreach (var s in h2) MapSongs(s);
            if (J.At(lib, "playlists") is JsonArray p2)
                foreach (var p in p2) if (J.At(p, "songs") is JsonArray ss) foreach (var s in ss) MapSongs(s);
            if (J.At(lib, "behavior") is JsonObject beh)
            {
                foreach (var kv in beh)
                {
                    if (!byId.TryGetValue(kv.Key, out var song) || kv.Value == null) continue;
                    var done = J.Num(kv.Value, "done", 0);
                    var plays = J.Num(kv.Value, "plays", 0);
                    var skips = J.Num(kv.Value, "skips", 0);
                    var w = done * 1.8 + plays * 0.5 - skips * 0.8;
                    if (w != 0) Collect(song, w * 0.5);
                }
            }

            return weights.Where(x => x.Value > 0.2)
                .OrderByDescending(x => x.Value)
                .Take(max)
                .Select(x => names[x.Key])
                .Where(x => x.Length > 0)
                .ToList();
        }

        /* ==================== 歌手同步 ==================== */

        /// <summary>
        /// 从 iTunes 歌手搜索结果里挑出真正的本尊：
        /// 完全同名优先、带曲风分类的优先（过滤爱好者空壳）、首字相同优先。
        /// </summary>
        private static JsonNode PickItunesArtist(string name, JsonArray arr)
        {
            if (arr == null || arr.Count == 0) return null;
            var seedNorm = CatalogKeys.Loose(name);
            JsonNode best = null;
            int bestScore = int.MinValue;
            foreach (var a in arr)
            {
                var an = J.Str(a, "artistName");
                if (an.Length == 0) continue;
                int sc = 0;
                if (CatalogKeys.SameName(name, an)) sc += 80;
                if (CatalogKeys.Loose(an) == seedNorm) sc += 40;
                if (J.Str(a, "primaryGenreName").Length > 0) sc += 25;
                if (seedNorm.Length > 0 && CatalogKeys.Loose(an).Length > 0
                    && CatalogKeys.Loose(an)[0] == seedNorm[0]) sc += 3;
                if (sc > bestScore) { bestScore = sc; best = a; }
            }
            return best ?? arr[0];
        }

        private async Task<CatalogArtist> SyncArtistAsync(string name, bool enrichMb, string lastFmKey, bool syncSimilar)
        {
            name = (name ?? "").Trim();
            if (name.Length == 0) return null;
            var artist = UpsertArtist(name);

            JsonNode best = null;
            var arr = await CatalogProviders.SearchArtistsAsync(name, 5);
            if (arr.Count > 0) best = PickItunesArtist(name, arr);

            string itunesId = best != null ? J.Str(best, "artistId") : "";
            var trackIds = new List<string>();
            var seen = new HashSet<string>(StringComparer.Ordinal);

            /* 每位歌手存 100 首热歌（lookup 一次最多可取 200，这里取前 100 兼顾同步耗时） */
            JsonArray songs = null;
            if (itunesId.Length > 0)
                songs = await CatalogProviders.LookupArtistSongsAsync(itunesId, 100);
            if (songs == null || songs.Count == 0)
                songs = await CatalogProviders.SearchSongsAsync(name, 100);

            foreach (var s in songs)
            {
                var title = J.Str(s, "trackName");
                var an = J.Str(s, "artistName");
                if (title.Length == 0 || an.Length == 0) continue;
                var tr = UpsertTrack(title, an, t =>
                {
                    ApplyItunesFields(t, s, "itunes");
                    t.ArtistId = artist.Id;
                });
                if (tr != null && seen.Add(tr.Id) && trackIds.Count < 100) trackIds.Add(tr.Id);
            }

            string artwork = "";
            string genre = "";
            lock (_lock)
            {
                if (_data.Artists.TryGetValue(artist.Id, out var a))
                {
                    if (itunesId.Length > 0) a.ItunesId = itunesId;
                    var g = best != null ? CatalogKeys.ToSimp(J.Str(best, "primaryGenreName")) : "";
                    if (g.Length > 0) a.Genre = g;
                    if (trackIds.Count > 0)
                    {
                        a.TrackIds = trackIds;
                        foreach (var id in trackIds)
                        {
                            if (_data.Tracks.TryGetValue(id, out var t) && !string.IsNullOrEmpty(t.Artwork)) { artwork = t.Artwork; break; }
                        }
                        if (a.Artwork.Length == 0 && artwork.Length > 0) a.Artwork = artwork;
                        if (a.Genre.Length == 0)
                        {
                            foreach (var id in trackIds)
                                if (_data.Tracks.TryGetValue(id, out var t) && !string.IsNullOrEmpty(t.Genre)) { a.Genre = t.Genre; break; }
                        }
                    }
                    a.TopSyncedAt = NowMs();
                    a.UpdatedAt = NowMs();
                    genre = a.Genre;
                }
            }

            if (enrichMb)
            {
                var mb = await CatalogProviders.MusicBrainzArtistAsync(name);
                if (mb != null)
                {
                    lock (_lock)
                    {
                        if (_data.Artists.TryGetValue(artist.Id, out var a))
                        {
                            a.MbId = J.Str(mb, "id");
                            if (J.At(mb, "tags") is JsonArray tags)
                            {
                                a.Tags = tags.Select(x => x?.ToString() ?? "").Where(x => x.Length > 0).Distinct().Take(8).ToList();
                            }
                        }
                    }
                }
            }

            if (!string.IsNullOrWhiteSpace(lastFmKey))
            {
                var tags = await CatalogProviders.LastFmTagsAsync(name, lastFmKey);
                if (tags.Count > 0)
                {
                    lock (_lock)
                    {
                        if (_data.Artists.TryGetValue(artist.Id, out var a))
                        {
                            foreach (var t in tags) if (!a.Tags.Contains(t)) a.Tags.Add(t);
                            if (a.Tags.Count > 10) a.Tags = a.Tags.Take(10).ToList();
                        }
                    }
                }
                if (syncSimilar)
                {
                    var sims = await CatalogProviders.LastFmSimilarAsync(name, lastFmKey);
                    var simIds = new List<string>();
                    foreach (var (simName, _) in sims.Take(6))
                    {
                        var s = await SyncArtistAsync(simName, enrichMb: false, lastFmKey: null, syncSimilar: false);
                        if (s != null) simIds.Add(s.Id);
                    }
                    if (simIds.Count > 0)
                    {
                        lock (_lock)
                        {
                            if (_data.Artists.TryGetValue(artist.Id, out var a)) a.Similar = simIds;
                        }
                    }
                }
            }

            return artist;
        }

        private async Task<CatalogArtist> EnsureArtistTopAsync(string artistId)
        {
            CatalogArtist a;
            bool need;
            lock (_lock)
            {
                if (!_data.Artists.TryGetValue(artistId, out a)) return null;
                need = a.TrackIds.Count == 0
                    || a.TrackIds.Count < ArtistTrackCap && NowMs() - a.TopSyncedAt > 24 * 3600 * 1000L
                    || NowMs() - a.TopSyncedAt > 7 * 24 * 3600 * 1000L;
            }
            if (!need) return a;

            await ExpandArtistSongsAsync(artistId, force: true);
            lock (_lock)
            {
                if (_data.Artists.TryGetValue(artistId, out var fresh)) return fresh;
            }
            return a;
        }

        /// <summary>
        /// 联网把某位歌手的全部曲目补进曲库（iTunes lookup 一次最多 200 首），
        /// 并更新歌手的 TrackIds / 封面 / 曲风。7 天内不重复拉取（force 可强制刷新）。
        /// 返回 true 表示这次真的联网拿到了数据。
        /// </summary>
        private async Task<bool> ExpandArtistSongsAsync(string artistId, bool force = false)
        {
            string name, itunesId;
            long fullAt;
            lock (_lock)
            {
                if (!_data.Artists.TryGetValue(artistId, out var a0)) return false;
                if (!force && a0.FullSyncedAt > 0 && NowMs() - a0.FullSyncedAt < 7 * 24 * 3600 * 1000L) return false;
                if (_expanding.Contains(artistId)) return false;   // 同一歌手不并发重复联网
                _expanding.Add(artistId);
                name = a0.Name;
                itunesId = a0.ItunesId ?? "";
                fullAt = a0.FullSyncedAt;
            }
            if (name.Length == 0)
            {
                lock (_lock) _expanding.Remove(artistId);
                return false;
            }
            try
            {
                // 还没有 iTunes 歌手 ID：先按名字查一次（同一套打分选本尊）
                if (itunesId.Length == 0)
                {
                    var artistArr = await CatalogProviders.SearchArtistsAsync(name, 5);
                    var best = PickItunesArtist(name, artistArr);
                    if (best != null)
                    {
                        itunesId = J.Str(best, "artistId");
                        lock (_lock)
                        {
                            if (_data.Artists.TryGetValue(artistId, out var a1))
                            {
                                if (itunesId.Length > 0) a1.ItunesId = itunesId;
                                var g = CatalogKeys.ToSimp(J.Str(best, "primaryGenreName"));
                                if (g.Length > 0 && a1.Genre.Length == 0) a1.Genre = g;
                            }
                        }
                    }
                }

                JsonArray lookup = null;
                if (itunesId.Length > 0)
                    lookup = await CatalogProviders.LookupArtistSongsAsync(itunesId, ArtistTrackCap);

                var merged = new JsonArray();
                if (lookup != null)
                    foreach (var s in lookup) merged.Add(s.DeepClone());

                // lookup 数量太少（或没有歌手 ID）再用歌曲搜索按歌手名补一轮，只收歌手名对得上的
                if (merged.Count < 20)
                {
                    var extra = await CatalogProviders.SearchSongsAsync(name, ArtistTrackCap);
                    var nameLoose = CatalogKeys.Loose(name);
                    if (extra != null)
                    {
                        foreach (var s in extra)
                        {
                            if (J.Str(s, "trackName").Length == 0) continue;
                            var an = CatalogKeys.Loose(J.Str(s, "artistName"));
                            if (an.Length == 0) continue;
                            if (an.Contains(nameLoose, StringComparison.Ordinal) || nameLoose.Contains(an, StringComparison.Ordinal))
                                merged.Add(s.DeepClone());
                        }
                    }
                }

                var ids = new List<string>();
                var seen = new HashSet<string>(StringComparer.Ordinal);
                foreach (var s in merged)
                {
                    var title = J.Str(s, "trackName");
                    var an = J.Str(s, "artistName");
                    if (title.Length == 0 || an.Length == 0) continue;
                    var tr = UpsertTrack(title, an, t =>
                    {
                        ApplyItunesFields(t, s, "itunes");
                        t.ArtistId = artistId;
                    });
                    if (tr != null && seen.Add(tr.Id) && ids.Count < ArtistTrackCap) ids.Add(tr.Id);
                }

                lock (_lock)
                {
                    if (_data.Artists.TryGetValue(artistId, out var a))
                    {
                        if (ids.Count > 0)
                        {
                            a.TrackIds = ids;
                            if (string.IsNullOrEmpty(a.Artwork))
                                foreach (var id in ids)
                                    if (_data.Tracks.TryGetValue(id, out var t) && !string.IsNullOrEmpty(t.Artwork)) { a.Artwork = t.Artwork; break; }
                            if (string.IsNullOrEmpty(a.Genre))
                                foreach (var id in ids)
                                    if (_data.Tracks.TryGetValue(id, out var t) && !string.IsNullOrEmpty(t.Genre)) { a.Genre = t.Genre; break; }
                        }
                        a.FullSyncedAt = NowMs();
                        a.TopSyncedAt = NowMs();
                        a.UpdatedAt = NowMs();
                    }
                }
                if (ids.Count > 0)
                {
                    Save();
                    return true;
                }
                // 一条都没拿到时不要标记 FullSyncedAt，下次还能重试
                lock (_lock)
                {
                    if (_data.Artists.TryGetValue(artistId, out var a2)) a2.FullSyncedAt = fullAt;
                }
                return false;
            }
            catch (Exception ex)
            {
                CzLog.Error("warn", "catalog", "补全歌手曲目失败：" + ex.Message);
                return false;
            }
            finally
            {
                lock (_lock) _expanding.Remove(artistId);
            }
        }

        /* ==================== 歌单 / 榜单快照 ==================== */

        private static readonly (string key, string name, string desc, string term)[] Themes =
        {
            ("huayu", "华语流行精选", "华语流行热歌 · 开放曲库快照", "華語流行"),
            ("cantopop", "粤语经典", "百听不厌的粤语金曲", "粵語經典"),
            ("classic", "华语经典回忆", "经典国语老歌", "經典國語老歌"),
            ("folk", "民谣时光", "木吉他与故事", "民謠"),
            ("rock", "摇滚现场", "热血与失真", "搖滾"),
            ("rnb", "R&B 与灵魂", "律动与 Groove", "R&B"),
            ("guofeng", "国风新韵", "民乐与戏腔", "中國風"),
            ("jpop", "日语流行", "J-Pop 人气曲", "J-POP"),
            ("kpop", "韩语流行", "K-Pop 热门", "K-POP"),
            ("west", "欧美流行", "Global Pop Hits", "Pop Hits"),
            ("light", "轻音乐", "放松与专注", "輕音樂"),
            ("electronic", "电子律动", "EDM 节奏", "電子音樂")
        };

        private async Task EnsurePlaylistsAsync(bool force)
        {
            bool need;
            lock (_lock)
            {
                need = force || _data.PlaylistsAt == 0
                       || _data.Playlists.Count < 4
                       || NowMs() - _data.PlaylistsAt > PlaylistIntervalMs;
            }
            if (!need) return;

            var built = new List<CatalogPlaylist>();
            var heat = new Dictionary<string, int>(StringComparer.Ordinal);
            var ranks = new Dictionary<string, int>(StringComparer.Ordinal);

            void CountTrack(string id)
            {
                if (id == null) return;
                heat[id] = heat.TryGetValue(id, out var h) ? h + 1 : 1;
            }

            /* ---- 排行榜快照：中文主流榜单（热歌/飙升/新歌/原创/金曲/说唱/电音/ACG）
             *      数据来自公开榜单接口（免登录），只收歌名/歌手/专辑/封面/时长；
             *      播放依旧走公开音源匹配，榜单更新时整批刷新。 ---- */
            async Task BuildChartAsync(string chartId, string plId, string name, string desc,
                int limit, int order, string fallbackGenre)
            {
                var arr = await CatalogProviders.ChartTracksAsync(chartId, limit);
                if (arr.Count == 0) return;
                var ids = new List<string>();
                var seen = new HashSet<string>(StringComparer.Ordinal);
                string cover = "";
                int rank = 0;
                foreach (var it in arr)
                {
                    var title = J.Str(it, "name");
                    var ar = J.At(it, "ar") as JsonArray;
                    var names = new List<string>();
                    if (ar != null)
                        foreach (var a in ar)
                        {
                            var nn = J.Str(a, "name");
                            if (nn.Length > 0) names.Add(nn);
                        }
                    var artist = string.Join("/", names);
                    if (title.Length == 0 || artist.Length == 0) continue;
                    rank++;
                    int myRank = rank;
                    var album = CatalogKeys.ToSimp(J.Str(it, "al.name"));
                    var art = J.Str(it, "al.picUrl");
                    if (art.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
                        art = "https://" + art.Substring("http://".Length);
                    var dur = J.Num(it, "dt", 0);
                    var tr = UpsertTrack(title, artist, t =>
                    {
                        if (album.Length > 0) t.Album = album;
                        if (art.Length > 0) t.Artwork = art;
                        if (dur > 0) t.DurationMs = dur;
                        if (string.IsNullOrEmpty(t.Genre)) t.Genre = fallbackGenre;
                        if (string.IsNullOrEmpty(t.Source)) t.Source = "chart";
                        if (t.ChartRank == 0 || myRank < t.ChartRank) t.ChartRank = myRank;
                    });
                    if (tr == null) continue;
                    if (seen.Add(tr.Id))
                    {
                        ids.Add(tr.Id);
                        CountTrack(tr.Id);
                        if (!ranks.TryGetValue(tr.Id, out var oldR) || myRank < oldR) ranks[tr.Id] = myRank;
                        if (cover.Length == 0 && !string.IsNullOrEmpty(tr.Artwork)) cover = tr.Artwork;
                    }
                    if (ids.Count >= limit) break;
                }
                if (ids.Count == 0) return;

                built.Add(new CatalogPlaylist
                {
                    Id = plId, Name = name, Desc = desc, Creator = "榜单快照（免登录）",
                    Kind = "chart", Source = "chart", Order = order, Cover = cover,
                    TrackIds = ids, UpdatedAt = NowMs()
                });
            }

            /* 顺序即发现页排行榜卡片顺序：热歌 / 飙升 / 新歌 排最前（页面下方还有它们的歌曲列表）。
             * 全部为中文主流榜单（公开榜单接口），电音/外语占比高的榜不放。 */
            await BuildChartAsync("3778678", "pl-hot", "热歌榜", "中文流行热歌 · 每日更新", 100, 0, "华语流行");
            await BuildChartAsync("19723756", "pl-rising", "飙升榜", "近期飙升最快的中文歌 · 每日更新", 100, 1, "华语流行");
            await BuildChartAsync("3779629", "pl-new", "新歌榜", "最近发行的中文新歌 · 每日更新", 100, 2, "华语流行");
            await BuildChartAsync("2884035", "pl-original", "原创榜", "华语原创音乐 · 每周更新", 100, 3, "独立原创");
            await BuildChartAsync("13372522766", "pl-trend", "潮流风向榜", "正在流行的风向标 · 每周更新", 100, 4, "潮流音乐");
            await BuildChartAsync("6723173524", "pl-web-hot", "网络热歌榜", "全网刷屏的中文热歌 · 每周更新", 100, 5, "华语流行");
            await BuildChartAsync("5059642708", "pl-guofeng-chart", "国风榜", "国风与戏腔人气作品 · 每周更新", 50, 6, "国风");
            await BuildChartAsync("991319590", "pl-rap", "中文说唱榜", "中文说唱人气作品 · 每周更新", 50, 7, "说唱");
            await BuildChartAsync("71385702", "pl-acg", "ACG 榜", "动漫游戏音乐热门 · 每周更新", 50, 8, "ACG");

            /* ---- 曲风歌单：iTunes 搜索快照（中文词用繁体/英文，台湾区命中率最高） ---- */
            int ord = 20;
            foreach (var th in Themes)
            {
                var arr = await CatalogProviders.SearchSongsAsync(th.term, 25);
                if (arr.Count == 0) { ord++; continue; }
                var ids = new List<string>();
                var seen = new HashSet<string>(StringComparer.Ordinal);
                foreach (var s in arr)
                {
                    var title = J.Str(s, "trackName");
                    var artist = J.Str(s, "artistName");
                    if (title.Length == 0 || artist.Length == 0) continue;
                    var tr = UpsertTrack(title, artist, t => ApplyItunesFields(t, s, "itunes"));
                    if (tr == null) continue;
                    if (seen.Add(tr.Id)) { ids.Add(tr.Id); if (ids.Count >= 25) break; }
                }
                if (ids.Count == 0) { ord++; continue; }
                foreach (var id in ids) CountTrack(id);
                string cover = "";
                lock (_lock)
                    foreach (var id in ids)
                        if (_data.Tracks.TryGetValue(id, out var t) && !string.IsNullOrEmpty(t.Artwork)) { cover = t.Artwork; break; }
                built.Add(new CatalogPlaylist
                {
                    Id = "pl-" + th.key, Name = th.name, Desc = th.desc, Creator = "曲库编辑",
                    Kind = "theme", Source = "itunes", Order = ord++, Cover = cover,
                    TrackIds = ids, UpdatedAt = NowMs()
                });
            }

            /* 汇总：重置热度后按本轮歌单重新计数（避免多次重建把热度越加越大） */
            lock (_lock)
            {
                foreach (var t in _data.Tracks.Values) { t.Heat = 0; t.ChartRank = 0; }
                foreach (var kv in heat)
                    if (_data.Tracks.TryGetValue(kv.Key, out var t)) t.Heat = kv.Value;
                foreach (var kv in ranks)
                    if (_data.Tracks.TryGetValue(kv.Key, out var t)) t.ChartRank = kv.Value;

                foreach (var pl in built) _data.Playlists[pl.Id] = pl;

                /* 下线的旧编辑歌单（海外榜 / 最新收录 / 旧华语榜）一并移除，只留现役榜单与曲风专题。
                 * 用户自己保存的歌单在 library.json，不在这里。 */
                var keep = new HashSet<string>(built.Select(b => b.Id), StringComparer.Ordinal);
                foreach (var id in _data.Playlists.Keys
                             .Where(k => k.StartsWith("pl-", StringComparison.Ordinal) && !keep.Contains(k)).ToList())
                    _data.Playlists.Remove(id);

                _data.PlaylistsAt = NowMs();
            }
            Save();
        }

        /* ==================== 搜索 ==================== */

        private async Task<JsonObject> SearchAsync(string type, string keyword, int page, int n, bool ensure = false)
        {
            keyword = (keyword ?? "").Trim();
            var kwLoose = CatalogKeys.Loose(keyword);
            n = Math.Clamp(n, 1, 50);
            if (page < 1) page = 1;

            if (type == "artist") return await SearchArtistsAsync(keyword, kwLoose, n, ensure);
            if (type == "playlist") return SearchPlaylistsJson(keyword, kwLoose, n);
            return await SearchSongsAsync(keyword, kwLoose, page, n);
        }

        private async Task<JsonObject> SearchSongsAsync(string keyword, string kwLoose, int page, int n)
        {
            List<string> MatchLocal()
            {
                var localIds = new List<(string id, int score)>();
                lock (_lock)
                {
                    foreach (var t in _data.Tracks.Values)
                    {
                        if (kwLoose.Length == 0) { localIds.Add((t.Id, 0)); continue; }
                        var nt = CatalogKeys.Loose(t.Title);
                        var na = CatalogKeys.Loose(t.Artist);
                        var nal = CatalogKeys.Loose(t.Album);
                        int sc = -1;
                        if (nt == kwLoose) sc = 100;
                        else if (nt.StartsWith(kwLoose, StringComparison.Ordinal)) sc = 80;
                        else if (na == kwLoose) sc = 75;
                        else if (na.StartsWith(kwLoose, StringComparison.Ordinal)) sc = 65;
                        else if (nt.Contains(kwLoose, StringComparison.Ordinal)) sc = 60;
                        else if (na.Contains(kwLoose, StringComparison.Ordinal)) sc = 50;
                        else if (nal.Contains(kwLoose, StringComparison.Ordinal)) sc = 30;
                        if (sc >= 0) localIds.Add((t.Id, sc));
                    }
                }
                return localIds.OrderByDescending(x => x.score).Select(x => x.id).ToList();
            }

            var local = MatchLocal();

            /* 关键词命中歌手（完全同名 / 名字包含）→ 联网把该歌手全部曲目补进库（最多 200 首），
             * 这样搜「周杰伦」「许嵩」这类歌手名能出来上百首，而不只是曲库热身时存的几十首。 */
            if (kwLoose.Length > 0)
            {
                var hitArtists = new List<(string id, bool exact)>();
                lock (_lock)
                {
                    foreach (var a in _data.Artists.Values)
                    {
                        var an = CatalogKeys.Loose(a.Name);
                        if (an.Length == 0) continue;
                        if (an == kwLoose) hitArtists.Add((a.Id, true));
                        else if (an.StartsWith(kwLoose, StringComparison.Ordinal)
                                 || (kwLoose.Length >= 2 && an.Contains(kwLoose, StringComparison.Ordinal)))
                            hitArtists.Add((a.Id, false));
                    }
                }

                /* 曲库里还没有这位歌手（例如搜「薛之谦」）→ 联网确认同名歌手后建档再补全 */
                if (hitArtists.Count == 0 && local.Count < 8)
                {
                    var arrA = await CatalogProviders.SearchArtistsAsync(keyword, 5);
                    var bestA = PickItunesArtist(keyword, arrA);
                    var bn = bestA != null ? J.Str(bestA, "artistName") : "";
                    var bnorm = CatalogKeys.Loose(bn);
                    if (bnorm.Length >= 2 && (bnorm == kwLoose || bnorm.Contains(kwLoose, StringComparison.Ordinal)
                                              || kwLoose.Contains(bnorm, StringComparison.Ordinal)))
                    {
                        var na = UpsertArtist(bn);
                        lock (_lock)
                        {
                            if (_data.Artists.TryGetValue(na.Id, out var a))
                            {
                                var itid = J.Str(bestA, "artistId");
                                if (itid.Length > 0 && a.ItunesId.Length == 0) a.ItunesId = itid;
                                var g = CatalogKeys.ToSimp(J.Str(bestA, "primaryGenreName"));
                                if (g.Length > 0 && a.Genre.Length == 0) a.Genre = g;
                            }
                        }
                        hitArtists.Add((na.Id, true));
                    }
                }

                bool expanded = false;
                foreach (var (aid, _) in hitArtists.OrderByDescending(x => x.exact).Take(2))
                {
                    if (await ExpandArtistSongsAsync(aid)) expanded = true;
                }
                if (expanded) local = MatchLocal();
            }

            /* 本地命中少时联网补搜（iTunes 免登录，速度快；主要服务「搜歌名」场景） */
            if (kwLoose.Length > 0 && local.Count < 8)
            {
                var arr = await CatalogProviders.SearchSongsAsync(keyword, 100);
                bool added = false;
                int target = Math.Min(200, Math.Max(60, n * 3));
                foreach (var s in arr)
                {
                    var title = J.Str(s, "trackName");
                    var artist = J.Str(s, "artistName");
                    if (title.Length == 0 || artist.Length == 0) continue;
                    // 只收与关键词真的相关的条目，避免把 iTunes 的模糊推荐污染进曲库
                    var nt = CatalogKeys.Loose(title);
                    var naL = CatalogKeys.Loose(artist);
                    if (!(nt.Contains(kwLoose, StringComparison.Ordinal) || naL.Contains(kwLoose, StringComparison.Ordinal)
                          || kwLoose.Contains(nt, StringComparison.Ordinal))) continue;
                    var before = 0;
                    lock (_lock) before = _data.Tracks.Count;
                    var tr = UpsertTrack(title, artist, t => ApplyItunesFields(t, s, "itunes"));
                    lock (_lock) { if (_data.Tracks.Count > before) added = true; }
                    if (tr != null && !local.Contains(tr.Id)) local.Add(tr.Id);
                    if (local.Count >= target) break;
                }
                if (added) Save();
            }

            var start = (page - 1) * n;
            var pageIds = local.Skip(start).Take(n).ToList();
            var list = new JsonArray();
            lock (_lock)
            {
                foreach (var id in pageIds)
                    if (_data.Tracks.TryGetValue(id, out var t)) list.Add(MapTrackSong(t));
            }
            return new JsonObject
            {
                ["code"] = 0,
                ["type"] = "song",
                ["list"] = list,
                ["total"] = local.Count,
                ["page"] = page,
                ["hasMore"] = start + pageIds.Count < local.Count,
                ["source"] = "catalog"
            };
        }

        private async Task<JsonObject> SearchArtistsAsync(string keyword, string kwLoose, int n, bool ensure = false)
        {
            /* 1.20.12.0：曲库自己的歌手只有种子 20 个，搜歌手基本搜不到，且只要曲库没被同步就全是空档案。
             * 搜索引擎（手机端搜索页「歌手」分类）走的是离线曲库索引（/api/index/artists，33 万条，带歌数）。
             * 这里直接转给索引；没命中时允许 ensure=1 对关键词做一次公开音源补全（/api/index/artist-fill）。 */
            var baseUrl = (_baseUrl?.Invoke() ?? "").TrimEnd('/');
            if (baseUrl.Length == 0) return new JsonObject { ["code"] = 0, ["type"] = "artist", ["list"] = new JsonArray(), ["total"] = 0, ["source"] = "catalog" };
            async Task<JsonArray> QueryIndexAsync()
            {
                try
                {
                    using var http = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromSeconds(8) };
                    var url = baseUrl + "/api/index/artists?keyword=" + Uri.EscapeDataString(keyword) + "&n=" + n;
                    var txt = await http.GetStringAsync(url).ConfigureAwait(false);
                    return (JsonNode.Parse(txt) as JsonObject)?["list"] as JsonArray ?? new JsonArray();
                }
                catch { return new JsonArray(); }
            }
            var arr = await QueryIndexAsync().ConfigureAwait(false);
            if (arr.Count == 0 && ensure && kwLoose.Length >= 2)
            {
                try
                {
                    using var http = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromSeconds(20) };
                    await http.GetStringAsync(baseUrl + "/api/index/artist-fill?name=" + Uri.EscapeDataString(keyword) + "&detail=0").ConfigureAwait(false);
                }
                catch { }
                arr = await QueryIndexAsync().ConfigureAwait(false);
            }
            // 输出沿用搜索页歌手卡的字段约定（name/alias/songCount/cover）
            var list = new JsonArray();
            foreach (var node in arr)
            {
                if (node is not JsonObject it) continue;
                var o = new JsonObject
                {
                    ["id"] = it["name"]?.ToString() ?? "",
                    ["name"] = it["name"]?.ToString() ?? "",
                    ["cover"] = it["cover"]?.ToString() ?? "",
                    ["alias"] = "",
                    ["songCount"] = it["songCount"]?.GetValue<int>() ?? 0,
                    ["source"] = "index"
                };
                list.Add(o);
            }
            return new JsonObject { ["code"] = 0, ["type"] = "artist", ["list"] = list, ["total"] = list.Count, ["source"] = "index" };
        }

        /* 1.20.12.0：曲库歌手搜索是「曲库自己建档的歌手」优先（同步时只收了 20 个种子歌手），
         * 结果只有 0~3 个、且个个都是 0 首歌的 iTunes 空档案（陈奕迅/邓紫棋/周杰伦全这样），
         * 点进歌手页就是空白。这里不再自己造数据，统一走离线曲库索引（33 万条）+ 补全：
         *   · 有索引的：直接用 /api/index/artists 的结果（带真实 songCount）；
         *   · 索引里没有的：请求搜索页的「歌手」分类时会显式走 /api/catalog/search?type=artist&ensure=1，
         *     由 CatalogService 对关键词调一次 TrackIndex 的歌手补全（公开音源），成功后再取索引里的歌手。 */

        private JsonObject SearchPlaylistsJson(string keyword, string kwLoose, int n)
        {
            var list = new JsonArray();
            lock (_lock)
            {
                var all = _data.Playlists.Values.OrderBy(p => p.Order).ToList();
                var matched = kwLoose.Length == 0
                    ? all
                    : all.Where(p => CatalogKeys.Loose(p.Name).Contains(kwLoose, StringComparison.Ordinal)
                                     || CatalogKeys.Loose(p.Desc).Contains(kwLoose, StringComparison.Ordinal)).ToList();
                // 没有精确匹配时也给编辑歌单，保证歌单搜索永远有可用内容（不依赖平台登录）
                var use = matched.Count > 0 ? matched : all;
                foreach (var p in use.Take(n))
                {
                    list.Add(new JsonObject
                    {
                        ["id"] = p.Id,
                        ["name"] = p.Name,
                        ["cover"] = p.Cover ?? "",
                        ["creator"] = p.Creator ?? "曲库编辑",
                        ["desc"] = p.Desc ?? "",
                        ["count"] = p.TrackIds?.Count ?? 0,
                        ["source"] = "catalog",
                        ["plId"] = p.Id
                    });
                }
            }
            return new JsonObject { ["code"] = 0, ["type"] = "playlist", ["list"] = list, ["total"] = list.Count, ["source"] = "catalog" };
        }

        /* ==================== 歌手 / 歌单详情 ==================== */

        private async Task<JsonObject> ArtistAsync(string id)
        {
            CatalogArtist a = null;
            lock (_lock)
            {
                if (_data.Artists.TryGetValue(id ?? "", out var found)) a = found;
            }
            if (a == null) return new JsonObject { ["code"] = -1, ["message"] = "曲库里没有这位歌手" };
            var list = new JsonArray();
            lock (_lock)
            {
                foreach (var tid in (a.TrackIds ?? new List<string>()).Take(ArtistTrackCap))
                    if (_data.Tracks.TryGetValue(tid, out var t)) list.Add(MapTrackSong(t));
            }
            return new JsonObject
            {
                ["code"] = 0,
                ["id"] = a.Id,
                ["name"] = a.Name,
                ["cover"] = a.Artwork ?? "",
                ["desc"] = string.Join(" · ", new[] { a.Genre }.Concat(a.Tags ?? new List<string>()).Where(x => !string.IsNullOrWhiteSpace(x))),
                ["list"] = list,
                ["source"] = "catalog"
            };
        }

        private async Task<JsonObject> ArtistSongsAsync(string id)
        {
            var artist = await EnsureArtistTopAsync(id ?? "");
            if (artist == null) return new JsonObject { ["code"] = -1, ["message"] = "曲库里没有这位歌手" };
            var list = new JsonArray();
            string name, cover, desc;
            lock (_lock)
            {
                name = artist.Name;
                cover = artist.Artwork ?? "";
                desc = string.Join(" · ", new[] { artist.Genre }.Concat(artist.Tags ?? new List<string>()).Where(x => !string.IsNullOrWhiteSpace(x)));
                foreach (var tid in (artist.TrackIds ?? new List<string>()).Take(ArtistTrackCap))
                    if (_data.Tracks.TryGetValue(tid, out var t)) list.Add(MapTrackSong(t));
            }
            return new JsonObject
            {
                ["code"] = list.Count > 0 ? 0 : 0,
                ["id"] = artist.Id,
                ["name"] = name,
                ["cover"] = cover,
                ["desc"] = desc,
                ["list"] = list,
                ["message"] = list.Count == 0 ? "这位歌手暂时没有可用的曲目数据" : "",
                ["source"] = "catalog"
            };
        }

        private JsonObject PlaylistsJson()
        {
            var list = new JsonArray();
            lock (_lock)
            {
                foreach (var p in _data.Playlists.Values.OrderBy(p => p.Order))
                {
                    var o = new JsonObject
                    {
                        ["id"] = p.Id,
                        ["name"] = p.Name,
                        ["desc"] = p.Desc ?? "",
                        ["cover"] = p.Cover ?? "",
                        ["creator"] = p.Creator ?? "",
                        ["kind"] = p.Kind ?? "",
                        ["count"] = p.TrackIds?.Count ?? 0,
                        ["updatedAt"] = p.UpdatedAt,
                        ["source"] = "catalog"
                    };
                    /* 排行榜卡片要直接显示前三首：随列表一并带上，省掉每个榜单独请求 */
                    if (p.Kind == "chart")
                    {
                        var top = new JsonArray();
                        foreach (var tid in (p.TrackIds ?? new List<string>()).Take(3))
                            if (_data.Tracks.TryGetValue(tid, out var t))
                                top.Add(new JsonObject { ["title"] = t.Title, ["author"] = t.Artist });
                        o["top"] = top;
                    }
                    list.Add(o);
                }
            }
            return new JsonObject { ["code"] = 0, ["list"] = list, ["source"] = "catalog" };
        }

        private JsonObject PlaylistJson(string id)
        {
            CatalogPlaylist p;
            lock (_lock)
            {
                if (!_data.Playlists.TryGetValue(id ?? "", out p))
                    return new JsonObject { ["code"] = -1, ["message"] = "曲库里没有这个歌单" };
            }
            var list = new JsonArray();
            lock (_lock)
            {
                foreach (var tid in p.TrackIds ?? new List<string>())
                    if (_data.Tracks.TryGetValue(tid, out var t)) list.Add(MapTrackSong(t));
            }
            return new JsonObject
            {
                ["code"] = 0,
                ["id"] = p.Id,
                ["name"] = p.Name,
                ["desc"] = p.Desc ?? "",
                ["cover"] = p.Cover ?? "",
                ["creator"] = p.Creator ?? "",
                ["total"] = list.Count,
                ["list"] = list,
                ["source"] = "catalog"
            };
        }

        /* ==================== 本地推荐算法 ==================== */

        private sealed class TrackScore
        {
            public CatalogTrack Track;
            public double Score;
            public string Reason;
            public string ArtistKey;
        }

        /// <summary>标题/歌手里有汉字或假名才算中文/日文歌（纯粹用来把英文、韩文等外语残留挡在中文推荐之外）</summary>
        private static bool HasAsianText(params string[] parts)
        {
            foreach (var s in parts)
            {
                if (string.IsNullOrEmpty(s)) continue;
                foreach (var ch in s)
                {
                    if ((ch >= '\u4E00' && ch <= '\u9FFF')      // 汉字
                        || (ch >= '\u3040' && ch <= '\u30FF'))  // 日文假名
                        return true;
                }
            }
            return false;
        }

        private async Task<JsonObject> RecommendAsync(int n, bool force)
        {
            n = Math.Clamp(n, 1, 50);
            await EnsureReadyForRecommendAsync();

            var lib = ReadLibraryNode();
            var weights = new Dictionary<string, double>(StringComparer.Ordinal);
            var displayNames = new Dictionary<string, string>(StringComparer.Ordinal);
            var knownTitles = new HashSet<string>(StringComparer.Ordinal);
            var knownKeys = new HashSet<string>(StringComparer.Ordinal);
            var knownArtists = new HashSet<string>(StringComparer.Ordinal);

            void AddArtist(string artist, double w)
            {
                foreach (var part in CatalogKeys.ArtistParts(artist))
                {
                    var k = CatalogKeys.Loose(part);
                    if (k.Length == 0) continue;
                    weights[k] = weights.TryGetValue(k, out var old) ? old + w : w;
                    if (!displayNames.ContainsKey(k)) displayNames[k] = part;
                    knownArtists.Add(k);
                }
            }
            void Collect(JsonNode song, double w)
            {
                if (song == null) return;
                var title = J.Str(song, "title");
                var author = J.Str(song, "author");
                if (title.Length > 0)
                {
                    knownTitles.Add(CatalogKeys.TitleNorm(title));
                    knownKeys.Add(CatalogKeys.TrackKey(title, author));
                }
                AddArtist(author, w);
            }

            int favCount = 0, histCount = 0;
            if (lib != null)
            {
                if (J.At(lib, "favorites") is JsonArray favs)
                    foreach (var s in favs) { Collect(s, 3.0); favCount++; }
                if (J.At(lib, "history") is JsonArray hist)
                {
                    int hn = hist.Count;
                    for (int i = 0; i < Math.Min(hn, 60); i++)
                    {
                        var pos = 1.0 - (double)i / Math.Max(20, hn);
                        Collect(hist[i], 0.8 * Math.Max(0.15, pos));
                        histCount++;
                    }
                }
                if (J.At(lib, "playlists") is JsonArray pls)
                {
                    foreach (var p in pls)
                    {
                        if (J.At(p, "songs") is JsonArray songs)
                        {
                            var w = songs.Count > 60 ? 0.2 : 0.35;
                            foreach (var s in songs) Collect(s, w);
                        }
                    }
                }
            }

            var topArtists = weights.Where(x => x.Value > 0.2).OrderByDescending(x => x.Value).Take(12).ToList();
            var cold = topArtists.Count == 0;

            /* 偏好曲风：把画像歌手的 catalog 曲风汇总加权（同时记下每个曲风下权重最高的 2 位歌手） */
            var genreWeights = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
            var genreOwners = new Dictionary<string, List<(double w, string name)>>(StringComparer.OrdinalIgnoreCase);
            var seedArtistIds = new HashSet<string>(StringComparer.Ordinal);
            lock (_lock)
            {
                foreach (var kv in topArtists)
                {
                    if (!_artistByKey.TryGetValue(kv.Key, out var aid)) continue;
                    seedArtistIds.Add(aid);
                    if (!_data.Artists.TryGetValue(aid, out var a)) continue;
                    var g = (a.Genre ?? "").Trim();
                    if (g.Length > 0)
                    {
                        genreWeights[g] = (genreWeights.TryGetValue(g, out var gw) ? gw : 0) + kv.Value;
                        if (!genreOwners.TryGetValue(g, out var gl)) { gl = new List<(double, string)>(); genreOwners[g] = gl; }
                        gl.Add((kv.Value, displayNames[kv.Key]));
                    }
                    foreach (var tag in a.Tags ?? new List<string>())
                    {
                        if (string.IsNullOrWhiteSpace(tag)) continue;
                        genreWeights[tag] = (genreWeights.TryGetValue(tag, out var tw) ? tw : 0) + kv.Value * 0.40;
                    }
                }
            }
            var topArtistNames = string.Join("、", topArtists.Take(2).Select(x => displayNames[x.Key]));
            var genreMax = genreWeights.Values.DefaultIfEmpty(1).Max();
            if (genreMax <= 0) genreMax = 1;

            /* 候选池 */
            var allTracks = new List<CatalogTrack>();
            var trackReason = new Dictionary<string, (string reason, double heat, int rank)>(StringComparer.Ordinal);
            lock (_lock)
            {
                allTracks = _data.Tracks.Values.ToList();
                foreach (var p in _data.Playlists.Values)
                {
                    var ids = p.TrackIds ?? new List<string>();
                    bool chart = p.Kind == "chart";
                    for (int i = 0; i < ids.Count; i++)
                    {
                        var id = ids[i];
                        if (!trackReason.TryGetValue(id, out var cur) || i < cur.rank)
                        {
                            var rr = chart ? (p.Name + " · 第 " + (i + 1) + " 位") : ("歌单「" + p.Name + "」");
                            trackReason[id] = (rr, (cur.heat) + (chart ? 1.0 : 0.55) / (i + 4.0), i);
                        }
                        else
                        {
                            trackReason[id] = (cur.reason, cur.heat + (chart ? 1.0 : 0.55) / (i + 4.0), cur.rank);
                        }
                    }
                }
            }

            var todayStart = (long)(DateTime.Now.Date - new DateTime(1970, 1, 1)).TotalMilliseconds;
            HashSet<string> shownToday;
            lock (_lock)
            {
                var expired = _data.Shown.Where(kv => kv.Value < todayStart).Select(kv => kv.Key).ToList();
                foreach (var k in expired) _data.Shown.Remove(k);
                shownToday = new HashSet<string>(_data.Shown.Keys, StringComparer.Ordinal);
            }

            var rnd = new Random(unchecked((int)(DateTime.Now.Ticks & 0x7fffffff) ^ (force ? Environment.TickCount : 0)));
            var scored = new List<TrackScore>();
            foreach (var t in allTracks)
            {
                if (t == null) continue;
                if (!HasAsianText(t.Title, t.Artist) && !(t.Heat > 0) && !(t.ChartRank > 0)) continue;   // 中文用户：纯英文歌（旧海外榜残留）不进推荐；有热度/上过榜的热门英文歌放行（1.12.0.42）
                if (t.DurationMs > 0 && t.DurationMs < 45000) continue;   // 过滤片段/试听版
                var nt = CatalogKeys.TitleNorm(t.Title);
                var key = !string.IsNullOrEmpty(t.Key) ? t.Key : CatalogKeys.TrackKey(t.Title, t.Artist);
                if (knownTitles.Contains(nt) || knownKeys.Contains(key)) continue;

                var akey = CatalogKeys.ArtistKey(t.Artist);
                double score = 0;
                string reason = null;

                // 1) 画像歌手本尊：给较低分（探索冷门歌，而不是重复热门）
                if (weights.TryGetValue(akey, out var aw) && aw > 0.5)
                {
                    score += 0.30;
                    if (!cold) reason = "你常听的「" + (displayNames.TryGetValue(akey, out var dn) ? dn : CatalogKeys.ToSimp(t.Artist)) + "」";
                }
                // 2) 曲风相近
                double gBoost = 0;
                if (!string.IsNullOrEmpty(t.Genre) && genreWeights.TryGetValue(t.Genre, out var gw))
                {
                    gBoost = 0.75 * Math.Min(1.0, gw / genreMax);
                    score += gBoost;
                    if (reason == null && topArtists.Count > 0)
                    {
                        string names = topArtistNames;
                        if (genreOwners.TryGetValue(t.Genre ?? "", out var gl) && gl.Count > 0)
                        {
                            var ownNames = gl.OrderByDescending(x => x.w).Take(2).Select(x => x.name).Where(x => x.Length > 0).ToList();
                            if (ownNames.Count > 0) names = string.Join("、", ownNames);
                        }
                        reason = "和常听的「" + names + "」同曲风";
                    }
                }
                // 3) 相似歌手（Last.fm 有 key 时才存在）
                lock (_lock)
                {
                    if (!string.IsNullOrEmpty(t.ArtistId) && _data.Artists.TryGetValue(t.ArtistId, out var ta))
                    {
                        foreach (var sid in ta.Similar ?? new List<string>())
                        {
                            if (seedArtistIds.Contains(sid)) { score += 0.55; if (reason == null) reason = "相似歌手推荐"; break; }
                        }
                    }
                }
                // 4) 榜单 / 歌单热度
                if (trackReason.TryGetValue(t.Id, out var tr))
                {
                    score += 0.65 * Math.Min(1.0, tr.heat);
                    if (reason == null) reason = tr.reason;
                    if (t.ChartRank > 0) score += 0.20 * Math.Max(0, 1.0 - (t.ChartRank - 1) / 50.0);
                }
                else if (t.Heat > 0)
                {
                    score += 0.18 * Math.Min(4, t.Heat);
                }
                // 5) 新鲜度
                if (t.ReleaseDate.Length >= 10 && DateTime.TryParse(t.ReleaseDate.Substring(0, 10), out var rd))
                {
                    var days = (DateTime.Now - rd).TotalDays;
                    if (days >= 0 && days <= 730) score += 0.12 * (1 - days / 730.0);
                }
                // 6) 探索
                score += rnd.NextDouble() * 0.45;

                if (reason == null) reason = cold ? "大家都在听" : "按你的口味探索";
                scored.Add(new TrackScore { Track = t, Score = score, Reason = reason, ArtistKey = akey });
            }

            if (scored.Count == 0)
                return new JsonObject { ["code"] = -1, ["message"] = "曲库暂无可用曲目，稍后再试" };

            scored.Sort((a, b) => b.Score.CompareTo(a.Score));

            var picked = new List<TrackScore>();
            var usedIds = new HashSet<string>(StringComparer.Ordinal);
            var artistCount = new Dictionary<string, int>(StringComparer.Ordinal);
            var genreCount = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
            int artistCap = 2;
            int genreCap = Math.Max(4, n / 4);

            void Take(TrackScore ts, bool respectCaps)
            {
                if (ts == null || !usedIds.Add(ts.Track.Id)) return;
                if (respectCaps)
                {
                    if (artistCount.TryGetValue(ts.ArtistKey, out var ac) && ac >= artistCap) { usedIds.Remove(ts.Track.Id); return; }
                    var g = ts.Track.Genre ?? "";
                    if (g.Length > 0 && genreCount.TryGetValue(g, out var gc) && gc >= genreCap) { usedIds.Remove(ts.Track.Id); return; }
                }
                picked.Add(ts);
                artistCount[ts.ArtistKey] = artistCount.TryGetValue(ts.ArtistKey, out var x) ? x + 1 : 1;
                var gg = ts.Track.Genre ?? "";
                if (gg.Length > 0) genreCount[gg] = genreCount.TryGetValue(gg, out var y) ? y + 1 : 1;
            }

            // 第一轮：排除今天已经推过的（「换一批」绝不重复）
            foreach (var ts in scored)
            {
                if (picked.Count >= n) break;
                if (shownToday.Contains(ts.Track.Id)) continue;
                Take(ts, true);
            }
            // 第二轮：放宽每位歌手上限
            if (picked.Count < n)
                foreach (var ts in scored)
                {
                    if (picked.Count >= n) break;
                    if (shownToday.Contains(ts.Track.Id)) continue;
                    Take(ts, false);
                }
            // 第三轮：曲库太小 / 换过多批后，允许重复今天推过的，但绝不推已知歌
            if (picked.Count < n)
                foreach (var ts in scored)
                {
                    if (picked.Count >= n) break;
                    Take(ts, false);
                }

            var list = new JsonArray();
            foreach (var ts in picked)
                list.Add(MapTrackSong(ts.Track, ts.Reason, ts.Score));

            lock (_lock)
            {
                var now = NowMs();
                foreach (var ts in picked) _data.Shown[ts.Track.Id] = now;
                if (_data.Shown.Count > 600)
                {
                    // 控制体积：保留最近 600 条
                    foreach (var k in _data.Shown.OrderByDescending(kv => kv.Value).Skip(600).Select(kv => kv.Key).ToList())
                        _data.Shown.Remove(k);
                }
            }
            Save();

            var topNames = new JsonArray();
            foreach (var kv in topArtists.Take(8)) topNames.Add(displayNames[kv.Key]);

            return new JsonObject
            {
                ["code"] = 0,
                ["date"] = DateTime.Now.ToString("yyyy-MM-dd"),
                ["source"] = "catalog",
                ["cold"] = cold,
                ["list"] = list,
                ["artists"] = topNames
            };
        }

        /// <summary>推荐请求时若曲库还没就绪：先起同步并等最多 12 秒，尽量首屏就有结果</summary>
        private async Task EnsureReadyForRecommendAsync()
        {
            bool ready;
            lock (_lock) ready = _data.Tracks.Count >= 20 && _data.Playlists.Count >= 2;
            if (ready) return;
            var task = SyncAsync(false);
            // 首次启动时容错：歌单快照约 15~20 秒就绪，先等 25 秒（只阻塞这一次首屏请求）
            try { await Task.WhenAny(task, Task.Delay(25000)); } catch { }
        }
    }
}
