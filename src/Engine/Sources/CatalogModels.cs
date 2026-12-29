using System;
using System.Collections.Generic;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace OrangeJuiceMusic.Engine.Sources
{
    /* ============================================================
     * 本地音乐资料库（catalog）：把「推荐 / 歌单 / 歌手」从平台登录态里解耦。
     *
     * 数据来自免登录的开放接口（iTunes Search / Apple 榜单 RSS / MusicBrainz /
     * 可选 Last.fm），全部缓存在 data/catalog.json。平台扫码登录只用于「同步我自己
     * 的歌单/收藏」，接口挂了或凭据过期，曲库照常可用。
     * ============================================================ */

    internal sealed class CatalogTrack
    {
        public string Id { get; set; } = "";
        public string Key { get; set; } = "";
        public string Title { get; set; } = "";
        public string Artist { get; set; } = "";
        public string ArtistId { get; set; } = "";
        public string Album { get; set; } = "";
        public string Artwork { get; set; } = "";
        public long DurationMs { get; set; }
        public string PreviewUrl { get; set; } = "";
        public string ReleaseDate { get; set; } = "";
        public string Genre { get; set; } = "";
        public string Source { get; set; } = "";
        /// <summary>在热门榜里的名次（1 起；0=未上榜），用于排序加权</summary>
        public int ChartRank { get; set; }
        /// <summary>被收进几个精选歌单 / 榜单（越多越热）</summary>
        public int Heat { get; set; }
        public long CreatedAt { get; set; }
    }

    internal sealed class CatalogArtist
    {
        public string Id { get; set; } = "";
        public string Key { get; set; } = "";
        public string Name { get; set; } = "";
        public string Artwork { get; set; } = "";
        public string Genre { get; set; } = "";
        public string Bio { get; set; } = "";
        public List<string> Tags { get; set; } = new();
        public string ItunesId { get; set; } = "";
        public string MbId { get; set; } = "";
        /// <summary>相似歌手（Last.fm 提供 api_key 时才有；否则推荐按曲风相近计算）</summary>
        public List<string> Similar { get; set; } = new();
        /// <summary>热门曲目（按平台热度顺序）</summary>
        public List<string> TrackIds { get; set; } = new();
        public long TopSyncedAt { get; set; }
        /// <summary>最近一次「全量曲目」补齐时间（搜索命中歌手 / 打开歌手页时联网拉过最多 200 首）</summary>
        public long FullSyncedAt { get; set; }
        public long UpdatedAt { get; set; }
    }

    internal sealed class CatalogPlaylist
    {
        public string Id { get; set; } = "";
        public string Name { get; set; } = "";
        public string Desc { get; set; } = "";
        public string Cover { get; set; } = "";
        public string Creator { get; set; } = "";
        public string Source { get; set; } = "";
        /// <summary>chart=排行榜（发现页置顶卡片）；theme=曲风专题歌单</summary>
        public string Kind { get; set; } = "";
        public int Order { get; set; }
        public List<string> TrackIds { get; set; } = new();
        public long UpdatedAt { get; set; }
    }

    internal sealed class CatalogData
    {
        /// <summary>数据结构版本：3=20 位种子歌手 × 100 首；4=榜单换成中文主流榜单（热歌/飙升/新歌/原创等），移除海外榜与最新收录</summary>
        public const int CurrentVersion = 4;
        public int Version { get; set; } = CurrentVersion;
        public long UpdatedAt { get; set; }
        /// <summary>最近一次完整同步时间（毫秒时间戳）</summary>
        public long LastSync { get; set; }
        /// <summary>歌单/榜单快照最近构建时间</summary>
        public long PlaylistsAt { get; set; }
        public Dictionary<string, CatalogTrack> Tracks { get; set; } = new();
        public Dictionary<string, CatalogArtist> Artists { get; set; } = new();
        public Dictionary<string, CatalogPlaylist> Playlists { get; set; } = new();
        /// <summary>当天已经推给过用户的曲目（避免「换一批」重复）</summary>
        public Dictionary<string, long> Shown { get; set; } = new();
    }

    internal static class CatalogKeys
    {
        /* 繁体字 → 简体字对照表（OpenCC 单字映射，见 CatalogSimpData.cs）。
         * iTunes 台湾区返回繁体（周杰倫 / 我不難過），本地种子与用户输入是简体，
         * 不做这层归一就会出现「同一个歌手两个条目」「搜不到榜单里的歌」「时长补不全」。 */
        private static readonly Dictionary<char, char> TradSimp = BuildTradSimp();

        private static Dictionary<char, char> BuildTradSimp()
        {
            var pairs = CatalogSimpData.Pairs;
            var d = new Dictionary<char, char>(pairs.Length / 2);
            for (int i = 0; i + 1 < pairs.Length; i += 2) d[pairs[i]] = pairs[i + 1];
            return d;
        }

        /// <summary>繁体转简体（逐字映射；表里没有的字原样保留）</summary>
        public static string ToSimp(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            StringBuilder sb = null;
            for (int i = 0; i < s.Length; i++)
            {
                if (TradSimp.TryGetValue(s[i], out var c))
                {
                    if (sb == null) { sb = new StringBuilder(s.Length); sb.Append(s, 0, i); }
                    sb.Append(c);
                }
                else sb?.Append(s[i]);
            }
            return sb == null ? s : sb.ToString();
        }

        /// <summary>去掉空白与所有标点、符号，繁转简后转小写（保留中日韩文字与数字）</summary>
        /// <remarks>热路径（索引加载每行都要调 3 次）：手写逐字扫描，不走正则；没改动时直接返回原串实例（省内存）</remarks>
        public static string Loose(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var simp = ToSimp(s);
            char[] buf = null;
            int len = 0;
            for (int i = 0; i < simp.Length; i++)
            {
                char c = simp[i];
                char lc = char.ToLowerInvariant(c);
                bool skip = char.IsWhiteSpace(lc) || char.IsPunctuation(lc) || char.IsSymbol(lc);
                if (buf == null)
                {
                    if (!skip && lc == c) continue;
                    buf = new char[simp.Length];
                    for (int j = 0; j < i; j++) buf[len++] = simp[j];
                }
                if (!skip) buf[len++] = lc;
            }
            return buf == null ? simp : new string(buf, 0, len);
        }

        /// <summary>歌名归一：去掉括号补充说明、繁转简、去掉所有标点</summary>
        public static string TitleNorm(string title)
        {
            var s = Regex.Replace(title ?? "", @"[（(【\[].*?[）)】\]]", "");
            s = Regex.Replace(ToSimp(s).ToLowerInvariant(), @"[^\p{L}\p{Nd}]+", "");
            return s;
        }

        /// <summary>主歌手（多歌手取第一位），用于匹配与限流</summary>
        public static string PrimaryArtist(string artist)
        {
            var parts = ArtistParts(artist);
            return parts.Length > 0 ? parts[0] : "";
        }

        /// <summary>拆分多歌手串（'/' '&amp;' '、' ',' 以及 feat/ft 标记）；手写扫描等价于旧正则，索引加载时每行都要调</summary>
        public static string[] ArtistParts(string artist)
        {
            if (string.IsNullOrEmpty(artist)) return Array.Empty<string>();
            var list = new List<string>(2);
            int start = 0, n = artist.Length;
            for (int i = 0; i < n; i++)
            {
                char c = artist[i];
                int sepLen = 0;
                if (c == '/' || c == '&' || c == '、' || c == ',') sepLen = 1;
                else if (IsFeatAt(artist, i, out int fl)) sepLen = fl;
                if (sepLen == 0) continue;
                if (i > start)
                {
                    var t0 = artist.Substring(start, i - start).Trim();
                    if (t0.Length > 0) list.Add(t0);
                }
                i += sepLen - 1;
                start = i + 1;
            }
            if (n > start)
            {
                var t1 = artist.Substring(start, n - start).Trim();
                if (t1.Length > 0) list.Add(t1);
            }
            return list.Count == 0 ? Array.Empty<string>() : list.ToArray();
        }

        private static bool IsWordChar(char c)
            => char.IsLetterOrDigit(c) || c == '_' || CharUnicodeInfo.GetUnicodeCategory(c) == UnicodeCategory.NonSpacingMark;

        /// <summary>position 处是否是一个独立成词的 feat/ft（可带一个 '.'，左右需满足词边界）</summary>
        private static bool IsFeatAt(string s, int i, out int len)
        {
            len = 0;
            char c = s[i];
            if (c != 'f' && c != 'F') return false;
            if (i > 0 && IsWordChar(s[i - 1])) return false;
            int j = i + 1;
            if (j < s.Length && (s[j] == 'e' || s[j] == 'E'))
            {
                if (j + 2 < s.Length && (s[j + 1] == 'a' || s[j + 1] == 'A') && (s[j + 2] == 't' || s[j + 2] == 'T')) j += 3;
                else return false;
            }
            else if (j < s.Length && (s[j] == 't' || s[j] == 'T')) j += 1;
            else return false;
            // 正则里 `\.?` 后面跟的 \b 决定点能不能被吃掉：只有点后紧跟单词字符时才算「词尾边界」；
            // 否则回溯不吃点（点会留在下一段里，如 "A feat. B" → ["A", ". B"]），与旧实现逐字一致
            if (j + 1 < s.Length && s[j] == '.' && IsWordChar(s[j + 1])) j++;
            else if (j < s.Length && IsWordChar(s[j])) return false;
            len = j - i;
            return true;
        }

        public static string ArtistKey(string name) => Loose(PrimaryArtist(name));

        public static string TrackKey(string title, string artist) => TitleNorm(title) + "|" + ArtistKey(artist);

        public static string Hash(string text, int len)
        {
            var hex = Convert.ToHexString(MD5.HashData(Encoding.UTF8.GetBytes(text ?? ""))).ToLowerInvariant();
            return len >= hex.Length ? hex : hex.Substring(0, len);
        }

        public static string TrackId(string title, string artist) => "cat-" + Hash(TrackKey(title, artist), 12);

        public static string ArtistId(string name) => "ar-" + Hash(ArtistKey(name), 10);

        /// <summary>名字是否指同一位歌手：归一后相等，或一方完整包含另一方（「周杰伦」/「周杰倫」这类繁简差异另由调用方处理）</summary>
        public static bool SameName(string a, string b)
        {
            var x = Loose(PrimaryArtist(a));
            var y = Loose(PrimaryArtist(b));
            if (x.Length == 0 || y.Length == 0) return false;
            if (x == y) return true;
            return x.Length >= 2 && y.Length >= 2 && (x.Contains(y) || y.Contains(x));
        }
    }
}
