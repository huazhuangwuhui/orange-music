using System;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using Android.Content;
using Android.Webkit;

namespace OrangeJuiceMusic.Android
{
    /// <summary>
    /// 登录流程的中转站：引擎侧发起、界面侧完成、结果回给等待中的 Task。
    /// </summary>
    internal static class LoginFlow
    {
        private static TaskCompletionSource<JsonObject> _pending;

        public static Task<JsonObject> ShowAsync(int timeoutMs)
        {
            // 已有一次在等就先收掉，避免同时开两个窗口
            _pending?.TrySetResult(new JsonObject
            {
                ["ok"] = false,
                ["cancelled"] = true,
                ["message"] = "已取消上一次登录"
            });

            var tcs = new TaskCompletionSource<JsonObject>();
            _pending = tcs;

            var activity = AppState.Current;
            if (activity == null)
                return Task.FromResult(new JsonObject
                {
                    ["ok"] = false,
                    ["message"] = "应用未在前台，请回到橙汁音乐后重试"
                });

            activity.RunOnUiThread(() =>
            {
                try
                {
                    var intent = new Intent(activity, typeof(LoginActivity));
                    intent.PutExtra("timeoutMs", timeoutMs);
                    activity.StartActivity(intent);
                }
                catch (Exception ex)
                {
                    Complete(new JsonObject { ["ok"] = false, ["message"] = "打开登录页失败：" + ex.Message });
                }
            });

            if (timeoutMs > 0)
            {
                _ = Task.Delay(timeoutMs).ContinueWith(_ => Complete(new JsonObject
                {
                    ["ok"] = false,
                    ["cancelled"] = true,
                    ["message"] = "登录超时，请重试"
                }));
            }

            return tcs.Task;
        }

        public static void Complete(JsonObject result)
        {
            var t = _pending;
            _pending = null;
            try { t?.TrySetResult(result); } catch { }
        }

        /// <summary>退出登录：清掉 WebView 里的站点 cookie，避免下次自动登回去</summary>
        public static async Task ClearCookiesAsync()
        {
            var done = new TaskCompletionSource<bool>();
            try
            {
                CookieManager.Instance.RemoveAllCookies(new ValueCallback(done));
            }
            catch { done.TrySetResult(false); }

            try
            {
                var finished = await Task.WhenAny(done.Task, Task.Delay(3000));
                if (finished != done.Task) done.TrySetResult(false);
                CookieManager.Instance.Flush();
            }
            catch { }
        }

        private sealed class ValueCallback : Java.Lang.Object, IValueCallback
        {
            private readonly TaskCompletionSource<bool> _tcs;
            public ValueCallback(TaskCompletionSource<bool> tcs) => _tcs = tcs;
            public void OnReceiveValue(Java.Lang.Object value) =>
                _tcs.TrySetResult(value?.ToString() == "true");
        }
    }
}
