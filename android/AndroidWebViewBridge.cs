using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using System.Text.Json.Nodes;
using Android.Webkit;
using OrangeJuiceMusic.Engine;

namespace OrangeJuiceMusic.Android
{
    /// <summary>
    /// 安卓端的「真实浏览器登录」实现。
    ///
    /// 桌面端是拉起外部 Chromium 用 CDP 驱动；安卓端不需要那套——
    /// 系统 WebView 本身就是真实浏览器内核，直接用它登录、再用 CookieManager 取凭证，
    /// 比 CDP 更稳也更快，还没有额外的进程开销。
    ///
    /// 与桌面端的语义对齐：
    ///   VisibleLoginAsync → 弹出登录窗口，用户登录成功后自动抓 cookie 返回
    ///   ReadAsync         → 读 WebView 里现有的站点 cookie
    ///   ClearAsync        → 清掉站点 cookie（退出登录）
    ///
    /// 扫码相关（Unikey/Poll）在手机上价值很低（要求另一台设备扫），
    /// 直接返回失败，让音源层退回它自己的接口兜底路径。
    /// </summary>
    internal sealed class AndroidWebViewBridge : IBrowserBridge
    {
        private const string Music = "https://music.163.com";

        public Task<JsonObject> UnikeyAsync() =>
            Task.FromResult(new JsonObject { ["ok"] = false, ["message"] = "手机端请使用登录窗口" });

        public Task<JsonObject> OpenAsync(string key) =>
            Task.FromResult(new JsonObject { ["ok"] = false, ["message"] = "手机端不支持扫码登录" });

        public Task<JsonObject> PollAsync(string key) =>
            Task.FromResult(new JsonObject { ["ok"] = false, ["message"] = "手机端不支持扫码登录" });

        public Task<JsonObject> ReadAsync() => Task.FromResult(ReadCookies());

        public Task CloseAsync() => Task.CompletedTask;

        public Task ClearAsync() => LoginFlow.ClearCookiesAsync();

        public Task<JsonObject> InfoAsync()
        {
            var map = ReadCookies();
            var names = new JsonArray();
            foreach (var kv in map) names.Add(kv.Key);
            return Task.FromResult(new JsonObject
            {
                ["alive"] = map.Count > 0,
                ["url"] = map.Count > 0 ? Music + "/" : "",
                ["cookies"] = names
            });
        }

        public Task<JsonObject> VisibleLoginAsync(int timeoutMs = 300000) =>
            LoginFlow.ShowAsync(timeoutMs);

        public Task<JsonObject> SilentLoginAsync()
        {
            var map = ReadCookies();
            var ok = map.ContainsKey("MUSIC_U") || map.ContainsKey("MUSIC_A");
            return Task.FromResult(new JsonObject
            {
                ["ok"] = ok,
                ["cookies"] = map
            });
        }

        public void Dispose() { }

        /// <summary>读音乐站点 cookie，转成与桌面端一致的 { 名: 值 } 结构</summary>
        internal static JsonObject ReadCookies()
        {
            var obj = new JsonObject();
            try
            {
                var raw = CookieManager.Instance.GetCookie(Music);
                if (string.IsNullOrEmpty(raw)) return obj;

                foreach (var part in raw.Split(';'))
                {
                    var seg = part.Trim();
                    if (seg.Length == 0) continue;
                    int eq = seg.IndexOf('=');
                    if (eq <= 0) continue;
                    obj[seg.Substring(0, eq).Trim()] = seg.Substring(eq + 1).Trim();
                }
            }
            catch { }
            return obj;
        }
    }
}
