using System;
using System.IO;
using System.Threading.Tasks;
using Microsoft.UI;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.Web.WebView2.Core;
using Windows.Graphics;
using Windows.UI;
using Windows.Media;
using Windows.Media.Playback;
using Windows.Storage.Streams;

namespace OrangeJuiceMusic
{
    public sealed partial class MainWindow : Window
    {
        private readonly EngineHost _engine = new EngineHost();
        private bool _closing;
        private bool _closedDone;   // OnClosed 防重入（Exit() 与 Close() 都可能触发）
        /// <summary>桌面歌词宿主（独立 WPF 进程）</summary>
        private readonly LyricHost _lyric = new LyricHost();
        private bool _lyricOn;
        /// <summary>系统媒体控制（SMTC）：让键盘媒体键 / 耳机线控能控制播放。</summary>
        private SystemMediaTransportControls _smtc;
        private MediaPlayer _smtcPlayer;

        public MainWindow()
        {
            InitializeComponent();
            Title = "橙汁音乐";

            try
            {
                ExtendsContentIntoTitleBar = true;
                // ⚠️ 只用 XAML 里那块“空白带”做拖拽区。
                // 绝对不要用 InputNonClientPointerSource.SetRegionRects(Caption) 把整条顶栏声明为标题栏——
                // 那会把搜索框一起吞进非客户区，鼠标点不进去、键盘打不了字（已踩过一次，别再犯）。
                SetTitleBar(DragBar);
                // 标题栏与网页顶栏同高（48px），系统按钮才会像“长在界面里”一样贴合
                try { AppWindow.TitleBar.PreferredHeightOption = TitleBarHeightOption.Tall; }
                catch (Exception ex) { App.Log("titlebar height: " + ex.Message); }
                var tb = AppWindow.TitleBar;
                tb.ButtonBackgroundColor = Colors.Transparent;
                tb.ButtonInactiveBackgroundColor = Colors.Transparent;
                tb.ButtonForegroundColor = Color.FromArgb(255, 233, 224, 216);
                tb.ButtonInactiveForegroundColor = Color.FromArgb(255, 138, 126, 118);
                tb.ButtonHoverBackgroundColor = Color.FromArgb(34, 255, 255, 255);
                tb.ButtonPressedBackgroundColor = Color.FromArgb(60, 255, 255, 255);
                tb.ButtonHoverForegroundColor = Colors.White;
            }
            catch (Exception ex) { App.Log("titlebar: " + ex.Message); }

            try { SystemBackdrop = new MicaBackdrop(); }
            catch (Exception ex) { App.Log("backdrop: " + ex.Message); }

            // 启动时先按上次保存的皮肤上色，避免深色闪一下再变白
            try { ApplySkin(ReadThemePref()); }
            catch (Exception ex) { App.Log("initial skin: " + ex.Message); }

            var wa = AppWindow;
            wa.Resize(new SizeInt32(1360, 860));
            CenterOnScreen(1360, 860);
            ClampToScreen();   // 万一上次退出时窗口在屏幕外，启动就拉回来
            try { wa.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "AppIcon.ico")); } catch (Exception ex) { App.Log("icon: " + ex.Message); }

            Closed += OnClosed;
            // 关闭拦截：可"最小化到托盘"继续放歌，也可直接退出。首次会询问一次（可勾选不再提醒）。
            try { AppWindow.Closing += OnAppWindowClosing; } catch (Exception ex) { App.Log("hook closing: " + ex.Message); }
            RootGrid.Loaded += async (s, e) =>
            {
                UpdateDragBarWidth();
                // 启动即挂托盘图标：窗口句柄此时已就绪，用户一开软件就能在托盘看到橙汁图标
                EnsureTray();
                InitHotkeys();          // 全局快捷键：软件运行期间（含最小化到托盘）控制播放/切歌
                WatchWakeSignal();       // 监听"再次启动"的唤醒信号，托盘隐藏时也能被叫出来
                await BootAsync();
            };
            RootGrid.SizeChanged += (s, e) => UpdateDragBarWidth();
        }

        /* ---------------- 关闭行为：托盘 / 退出 ----------------
         * 偏好存在 library.json 的 settings.closeAction：
         *   'ask'  每次问（默认，仅当"不再提醒"没勾时）
         *   'tray' 最小化到托盘
         *   'exit' 直接退出
         * 以及 settings.closeDontAsk 表示"不再提醒"。
         */
        private bool _reallyExit;
        private TrayIcon _tray;

        private (string action, bool dontAsk) ReadClosePref()
        {
            string action = "ask";
            bool dontAsk = false;
            try
            {
                var p = Path.Combine(EngineHost.DataDir, "library.json");
                if (!File.Exists(p)) return (action, dontAsk);
                using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(p));
                if (doc.RootElement.TryGetProperty("settings", out var st))
                {
                    if (st.TryGetProperty("closeAction", out var a) && a.ValueKind == System.Text.Json.JsonValueKind.String)
                        action = a.GetString() ?? "ask";
                    if (st.TryGetProperty("closeDontAsk", out var d) && d.ValueKind == System.Text.Json.JsonValueKind.True)
                        dontAsk = true;
                }
            }
            catch { }
            return (action, dontAsk);
        }

        private async void OnAppWindowClosing(AppWindow sender, AppWindowClosingEventArgs args)
        {
            if (_reallyExit) return;      // 真的要走，放行

            // 正在录制快捷键时先结束录制并恢复热键：接下来可能只是隐藏到托盘，
            // 不恢复的话键盘会被钩子扣住、全局热键也停留在暂停状态。
            CancelKeyCaptureIfActive();

            var (action, dontAsk) = ReadClosePref();
            App.Log("closing: action=" + action + " dontAsk=" + dontAsk);

            if (dontAsk && action == "tray")
            {
                args.Cancel = true;
                HideToTray();
                return;
            }
            if (dontAsk && action == "exit")
            {
                _reallyExit = true;
                return;
            }

            // 需要询问：先取消关闭，弹选择框
            args.Cancel = true;
            try
            {
                var choice = await AskCloseActionAsync();
                if (choice == null) return;                 // 用户点了取消，什么都不做
                var c = choice.Value;
                if (c.closeAction == "tray")
                {
                    if (c.dontAsk) SaveClosePref("tray", true);
                    HideToTray();
                }
                else
                {
                    if (c.dontAsk) SaveClosePref("exit", true);
                    ExitApp();
                }
            }
            catch (Exception ex) { App.Log("closing dialog: " + ex.Message); }
        }

        private void SaveClosePref(string action, bool dontAsk)
        {
            try
            {
                var p = Path.Combine(EngineHost.DataDir, "library.json");
                if (!File.Exists(p)) return;
                using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(p));
                var dict = System.Text.Json.JsonSerializer.Deserialize<System.Collections.Generic.Dictionary<string, object>>(File.ReadAllText(p));
                if (dict == null) return;
                if (!dict.TryGetValue("settings", out var stObj) || stObj is not System.Text.Json.JsonElement stEl)
                    return;
                var settings = System.Text.Json.JsonSerializer.Deserialize<System.Collections.Generic.Dictionary<string, object>>(stEl.GetRawText())
                               ?? new System.Collections.Generic.Dictionary<string, object>();
                settings["closeAction"] = action;
                settings["closeDontAsk"] = dontAsk;
                dict["settings"] = settings;
                File.WriteAllText(p, System.Text.Json.JsonSerializer.Serialize(dict));
                App.Log("closing pref saved: " + action + " dontAsk=" + dontAsk);
            }
            catch (Exception ex) { App.Log("save close pref: " + ex.Message); }
        }

        /// <summary>弹出「最小化到托盘 / 直接关闭」选择框，带"不再提醒"勾选。</summary>
        private async System.Threading.Tasks.Task<(string closeAction, bool dontAsk)?> AskCloseActionAsync()
        {
            var check = new CheckBox
            {
                Content = "不再提醒（以后都按这次的选择，可在偏好设置里修改）",
                FontSize = 12,
                Margin = new Thickness(0, 14, 0, 0)
            };
            var body = new StackPanel { Spacing = 8, MinWidth = 360 };
            body.Children.Add(new TextBlock
            {
                Text = "要把橙汁音乐最小化到系统托盘继续放歌，还是直接关闭？",
                TextWrapping = TextWrapping.Wrap,
                FontSize = 13
            });
            body.Children.Add(check);

            var dlg = new ContentDialog
            {
                XamlRoot = RootGrid.XamlRoot,
                Title = "关闭橙汁音乐",
                Content = body,
                PrimaryButtonText = "最小化到托盘",
                CloseButtonText = "直接退出",
                SecondaryButtonText = "取消",
                DefaultButton = ContentDialogButton.Primary
            };

            var result = await dlg.ShowAsync();
            if (result == ContentDialogResult.None) return null;         // 取消
            if (result == ContentDialogResult.Primary) return ("tray", check.IsChecked == true);
            return ("exit", check.IsChecked == true);
        }

        /// <summary>隐藏到托盘并显示托盘图标。</summary>
        /// <summary>
        /// 确保托盘图标已创建（幂等）。
        /// 用户要求"软件一启动就有托盘图标"，所以启动时就会调它，不再等到最小化才建。
        /// </summary>
        private void EnsureTray()
        {
            if (_tray != null) return;
            try
            {
                _hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
                _tray = new TrayIcon(_hwnd, ShowFromTray, ExitApp, OnTrayCommand);
                _tray.LyricChecked = _lyricOn;
                var ico = Path.Combine(AppContext.BaseDirectory, "Assets", "AppIcon.ico");
                _tray.Show(ico, "橙汁音乐");
                App.Log("tray: 启动时已创建");
            }
            catch (Exception ex) { App.Log("ensure tray: " + ex.Message); }
        }

        private void HideToTray()
        {
            try
            {
                EnsureTray();
                // 用 Win32 隐藏：AppWindow.Hide() 之后 AppWindow.Show() 会抛 0x8007000B，
                // ShowWindow(SW_HIDE) + SW_SHOW 才是可靠的一对。
                ShowWindow(_hwnd, SW_HIDE);
                App.Log("closing: 已最小化到托盘");
            }
            catch (Exception ex) { App.Log("hide to tray: " + ex.Message); }
        }

        private void ShowFromTray()
        {
            try
            {
                _hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
                ShowWindow(_hwnd, SW_SHOW);
                ShowWindow(_hwnd, SW_RESTORE);
                SetForegroundWindow(_hwnd);
                // 注意：这里不要再调 Activate()。WinUI 的窗口被 ShowWindow(SW_HIDE) 隐藏后，
                // 调 Activate 会抛 0x8007000B（"试图加载格式不正确的程序"），
                // SetForegroundWindow 已足够把窗口提到前台。
                App.Log("tray: 从托盘恢复");
            }
            catch (Exception ex) { App.Log("show from tray: " + ex.Message); }
        }

        /// <summary>
        /// 监听"唤醒信号"：用户再点一次快捷方式时，新进程会写 wake.signal；
        /// 这里定时看它有没有变化，变了就把窗口从托盘恢复出来。
        /// 解决"最小化到托盘后，用户再点图标没反应"的问题。
        /// </summary>
        private void WatchWakeSignal()
        {
            try
            {
                System.Threading.Tasks.Task.Run(async () =>
                {
                    long last = 0;
                    while (!_closing)
                    {
                        try
                        {
                            if (File.Exists(App.WakeSignalPath))
                            {
                                var txt = File.ReadAllText(App.WakeSignalPath).Trim();
                                long.TryParse(txt, out var ts);
                                if (ts > last)
                                {
                                    last = ts;
                                    DispatcherQueue.TryEnqueue(() =>
                                    {
                                        if (IsWindowHidden()) ShowFromTray();
                                    });
                                }
                            }
                        }
                        catch { }
                        await System.Threading.Tasks.Task.Delay(300);
                    }
                });
            }
            catch (Exception ex) { App.Log("watch wake signal: " + ex.Message); }
        }

        private bool IsWindowHidden()
        {
            try
            {
                var h = WinRT.Interop.WindowNative.GetWindowHandle(this);
                return !IsWindowVisible(h);
            }
            catch { return false; }
        }

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hwnd);

        /* ---------- 全局快捷键控制器 ----------
         * 配置存在 library.json 的 settings.hotkeys：
         *   { enabled: true, playPause: 'Ctrl+Alt+Space', prev: 'Ctrl+Alt+ArrowLeft', next: 'Ctrl+Alt+ArrowRight' }
         * 用 RegisterHotKey 挂在主窗口 HWND 上：软件运行期间（含最小化到托盘、焦点在别的程序）全局有效。
         * 偏好设置里改键 → 网页 postMessage({type:'hotkeys'}) → 立刻重新注册并把结果回执给 __hotkeyResult。 */
        private HotkeyManager _hotkeys;
        private KeyCaptureHook _keyCapture;   // 录制快捷键期间的键盘钩子（见 KeyCaptureHook.cs）
        private Microsoft.UI.Dispatching.DispatcherQueueTimer _captureTimer;   // 录制超时兜底：绝不把键盘一直扣住
        private const string DefaultHkPlayPause = "Ctrl+Alt+Space";
        private const string DefaultHkPrev = "Ctrl+Alt+ArrowLeft";
        private const string DefaultHkNext = "Ctrl+Alt+ArrowRight";
        // 最近一次生效的热键配置：录制期间会被暂停，取消/超时要按这份配置恢复
        private bool _hkCfgEnabled = true;
        private string _hkCfgPlayPause = DefaultHkPlayPause;
        private string _hkCfgPrev = DefaultHkPrev;
        private string _hkCfgNext = DefaultHkNext;

        private (bool enabled, string playPause, string prev, string next) ReadHotkeyPref()
        {
            bool enabled = true;
            string playPause = DefaultHkPlayPause, prev = DefaultHkPrev, next = DefaultHkNext;
            try
            {
                var p = Path.Combine(EngineHost.DataDir, "library.json");
                if (!File.Exists(p)) return (enabled, playPause, prev, next);
                using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(p));
                if (doc.RootElement.TryGetProperty("settings", out var st) &&
                    st.TryGetProperty("hotkeys", out var hk) &&
                    hk.ValueKind == System.Text.Json.JsonValueKind.Object)
                {
                    if (hk.TryGetProperty("enabled", out var en))
                        enabled = en.ValueKind != System.Text.Json.JsonValueKind.False;
                    // 没写这个字段用默认值；写了空串 "" 表示用户主动清除，保持为空
                    if (hk.TryGetProperty("playPause", out var a) && a.ValueKind == System.Text.Json.JsonValueKind.String) playPause = a.GetString() ?? "";
                    if (hk.TryGetProperty("prev", out var b) && b.ValueKind == System.Text.Json.JsonValueKind.String) prev = b.GetString() ?? "";
                    if (hk.TryGetProperty("next", out var c) && c.ValueKind == System.Text.Json.JsonValueKind.String) next = c.GetString() ?? "";
                }
            }
            catch (Exception ex) { App.Log("read hotkeys: " + ex.Message); }
            return (enabled, playPause, prev, next);
        }

        /// <summary>重新注册热键并返回 JSON 回执（失败为 null）。</summary>
        private string ApplyHotkeys(bool enabled, string playPause, string prev, string next)
        {
            try
            {
                if (_hotkeys == null)
                {
                    if (_hwnd == IntPtr.Zero) _hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
                    _hotkeys = new HotkeyManager(_hwnd, OnHotkeyPressed);
                }
                var res = _hotkeys.Apply(enabled, playPause, prev, next);
                _hkCfgEnabled = enabled; _hkCfgPlayPause = playPause; _hkCfgPrev = prev; _hkCfgNext = next;
                return res;
            }
            catch (Exception ex)
            {
                App.Log("hotkeys apply fail: " + ex.Message);
                return null;
            }
        }

        /* ---------- 录制快捷键（低级键盘钩子）----------
         * 网页进入录制时发 {type:'hotkeys', capture:true, suspend:true}：
         *   ① 先注销全局热键 —— 不然用户按到已注册的组合会被 WM_HOTKEY 抢走，录不进来；
         *   ② 装键盘钩子 —— Ctrl+Space 这类组合会被输入法吞掉，网页 keydown 收不到，
         *      低级钩子在输入法之前截到按键，翻译后经 window.__hotkeyCapture(...) 发给网页。
         * 录制结束（保存/取消/失焦/关窗）或 60 秒超时都会卸钩子并恢复全局热键。 */
        private const int KeyCaptureTimeoutSec = 60;

        private void StartKeyCapture()
        {
            try
            {
                if (_keyCapture == null) _keyCapture = new KeyCaptureHook(OnCaptureKey);
                _keyCapture.Start();
                if (_captureTimer == null)
                {
                    _captureTimer = DispatcherQueue.CreateTimer();
                    _captureTimer.Interval = TimeSpan.FromSeconds(KeyCaptureTimeoutSec);
                    _captureTimer.IsRepeating = false;
                    _captureTimer.Tick += (s, e) => OnCaptureTimeout();
                }
                _captureTimer.Stop();
                _captureTimer.Start();
            }
            catch (Exception ex) { App.Log("keycapture start fail: " + ex.Message); }
        }

        private void EndKeyCapture()
        {
            try { _captureTimer?.Stop(); } catch { }
            try { _keyCapture?.Stop(); } catch { }
        }

        /// <summary>钩子把按键翻译成和网页一致的 code / 修饰键，交给网页走同一套录制校验。</summary>
        private void OnCaptureKey(string code, bool ctrl, bool alt, bool shift, bool win)
        {
            try
            {
                var ev = System.Text.Json.JsonSerializer.Serialize(new
                {
                    code,
                    ctrlKey = ctrl,
                    altKey = alt,
                    shiftKey = shift,
                    metaKey = win,
                });
                _ = CoreWebView2Execute("window.__hotkeyCapture && window.__hotkeyCapture(" + ev + ")");
            }
            catch (Exception ex) { App.Log("keycapture dispatch: " + ex.Message); }
        }

        /// <summary>录制超时兜底：卸钩子、恢复热键，并让网页退出录制状态。</summary>
        private void OnCaptureTimeout()
        {
            App.Log("keycapture: 录制超时（" + KeyCaptureTimeoutSec + "s），自动结束并恢复热键");
            EndKeyCapture();
            try { _hotkeys?.Apply(_hkCfgEnabled, _hkCfgPlayPause, _hkCfgPrev, _hkCfgNext); } catch { }
            _ = CoreWebView2Execute("window.__hotkeyCapture && window.__hotkeyCapture({code:'Escape',ctrlKey:false,altKey:false,shiftKey:false,metaKey:false})");
        }

        /// <summary>录制中关闭/隐藏窗口时调用：结束录制并立刻恢复全局热键，不能让键盘一直被钩子扣着。</summary>
        private void CancelKeyCaptureIfActive()
        {
            try
            {
                bool hooked = _keyCapture != null && _keyCapture.IsActive;
                bool timerOn = _captureTimer != null && _captureTimer.IsRunning;
                if (!hooked && !timerOn) return;
                App.Log("keycapture: 关闭时取消录制并恢复热键");
                EndKeyCapture();
                _hotkeys?.Apply(_hkCfgEnabled, _hkCfgPlayPause, _hkCfgPrev, _hkCfgNext);
            }
            catch (Exception ex) { App.Log("keycapture cancel: " + ex.Message); }
        }

        /// <summary>启动时按 library.json 里的设置注册热键（不弹提示，失败只记日志）。</summary>
        private void InitHotkeys()
        {
            try
            {
                var (enabled, playPause, prev, next) = ReadHotkeyPref();
                var res = ApplyHotkeys(enabled, playPause, prev, next);
                App.Log("hotkeys init: enabled=" + enabled + " playPause=[" + playPause + "] prev=[" + prev + "] next=[" + next + "] → " + res);
            }
            catch (Exception ex) { App.Log("hotkeys init fail: " + ex.Message); }
        }

        /// <summary>WM_HOTKEY 回调：转成网页的 window.__mediaKey(...)，复用现有播放控制。</summary>
        private void OnHotkeyPressed(string action)
        {
            try
            {
                App.Log("hotkey pressed: " + action);
                // 'toggle' 是真·播放↔暂停；__mediaKey('play') 是"确保播放"，不能拿来切换
                string fn = action == HotkeyManager.ActPlayPause ? "toggle" : action;
                _ = CoreWebView2Execute("window.__mediaKey && window.__mediaKey('" + fn + "')");
            }
            catch (Exception ex) { App.Log("hotkey dispatch fail: " + ex.Message); }
        }

        /// <summary>
        /// 托盘菜单命令：转成网页的既有动作，避免两套播放逻辑。
        /// playpause/prev/next 复用 window.__mediaKey；桌面歌词复用 __onDlClosed 的反向开关。
        /// </summary>
        private void OnTrayCommand(string cmd)
        {
            try
            {
                App.Log("tray cmd: " + cmd);
                switch (cmd)
                {
                    case "playpause":
                        // 托盘菜单写的是「播放 / 暂停」，要用 toggle 才是真的切换；
                        // __mediaKey('play') 只保证"变成播放"，正在放的时候不会暂停。
                        _ = CoreWebView2Execute("window.__mediaKey && window.__mediaKey('toggle')");
                        break;
                    case "prev":
                        _ = CoreWebView2Execute("window.__mediaKey && window.__mediaKey('prev')");
                        break;
                    case "next":
                        _ = CoreWebView2Execute("window.__mediaKey && window.__mediaKey('next')");
                        break;
                    case "toggledl":
                        ToggleDesktopLyric(!_lyricOn);
                        if (_tray != null) _tray.LyricChecked = _lyricOn;
                        break;
                    case "settings":
                        ShowFromTray();
                        _ = CoreWebView2Execute("window.__trayOpenSettings && window.__trayOpenSettings()");
                        break;
                }
            }
            catch (Exception ex) { App.Log("tray cmd fail: " + ex.Message); }
        }

        /// <summary>在网页里执行一段脚本（失败静默，不影响托盘可用性）。</summary>
        private async System.Threading.Tasks.Task CoreWebView2Execute(string js)
        {
            try
            {
                if (Web?.CoreWebView2 != null)
                    await Web.CoreWebView2.ExecuteScriptAsync(js);
            }
            catch (Exception ex) { App.Log("tray exec: " + ex.Message); }
        }

        /// <summary>真正退出（托盘菜单/选择"直接退出"都走这里）。</summary>
        private void ExitApp()
        {
            try
            {
                App.Log("exit app: 托盘/关闭菜单请求退出");
                _reallyExit = true;
                _tray?.Dispose();
                _tray = null;
                /* 之前这里只调 AppWindow.Destroy()。
                 * WinUI 3 里 Destroy 只是销毁底层 HWND：既不触发 Closed 事件
                 * （OnClosed 不跑 → 引擎不 Dispose、单实例互斥量不释放），
                 * 也不结束消息循环 → 进程变成"没窗口但还活着"的僵尸：
                 *   1. 再点桌面快捷方式 → 新进程拿到不到互斥量 → 被唤醒逻辑挡回
                 *   2. 或者旧进程根本没窗口可显示 → 用户感觉"打不开了"
                 * 正确做法是走 Application.Current.Exit()：它会关闭窗口、触发 Closed
                 * （OnClosed 里已有清理 + ReleaseSingleInstance），并结束消息循环。 */
                if (Microsoft.UI.Xaml.Application.Current != null)
                    Microsoft.UI.Xaml.Application.Current.Exit();
                else
                    Close();
            }
            catch (Exception ex)
            {
                App.Log("exit app: " + ex.Message);
                try { Close(); } catch { }
            }
        }

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        private const int SW_HIDE = 0;
        private const int SW_SHOW = 5;
        private const int SW_RESTORE = 9;

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern uint GetDpiForWindow(IntPtr hWnd);

        /// <summary>
        /// 拖拽区宽度 = 顶栏空白段（搜索框右缘之后）→ 窗口按钮左侧，避免压到搜索框。
        /// 用逻辑像素，XAML 会自动按 DPI 缩放。
        /// </summary>
        // 拖拽区左边界。必须严格大于"搜索框 + 清空按钮"的右缘。
        //
        // 实测（2026-12-12，窗口宽 1360，用 Win32 mouse_event 注入真实鼠标事件探测）：
        //   · 搜索框右缘 ≈ 658，清空按钮占据 686~726
        //   · 旧值 740 会让 DragBar 左缘落到 666（因 Width 被动态设为 w-740-148）
        //   · 结果：按钮整块压在拖拽区下面，网页收不到任何鼠标事件，
        //     表现为"点 X 没反应、hover 也不变色"，怎么改 CSS 都无效。
        // 现在改为 760 并额外留 margin，保证 DragBar 左缘一定在按钮右侧。
        private const double DragBarLeftInset = 830;
        private const double WindowButtonsWidth = 148;
        // 搜索框 + 清空按钮最右缘（网页逻辑像素）。
        // 实测（1.9.10）：搜索框 310~730，清空按钮 705~721，而我们能收到鼠标事件只到 713。
        // 也就是说 DragBar 左缘实际落在了 713 —— 正好把按钮右半段盖住，
        // 用户表现为"要点 X 偏左一点才有效"。这里把要求提高到 745（按钮右缘 721 + 24 余量），
        // 并在收敛分支里强制生效（原先是 760 但小于 LeftInset，永远不触发）。
        private const double SearchAreaRight = 785;

        private void UpdateDragBarWidth()
        {
            try
            {
                double w = RootGrid.ActualWidth;
                if (w <= 0) return;
                // 直接用「窗口宽 - 右侧按钮区 - 搜索区右缘」算宽度，
                // 这样 DragBar 左缘 = max(DragBarLeftInset, SearchAreaRight)，不会再压到清空按钮。
                double leftEdge = Math.Max(DragBarLeftInset, SearchAreaRight);
                double barW = w - WindowButtonsWidth - leftEdge;
                // 窗口窄到拖拽区会退化时直接收成 0：宁可这一段不能拖，也绝不覆盖输入框
                DragBar.Width = barW < 120 ? 0 : barW;
                DragBar.Opacity = barW < 120 ? 0 : 1;
                if (Math.Abs(barW - _lastBarW) > 4)
                {
                    _lastBarW = barW;
                    App.Log("dragbar clientW=" + (int)w + " range=" + (int)DragBarLeftInset + ".." + (int)(DragBarLeftInset + Math.Max(0, barW)));
                }
            }
            catch (Exception ex) { App.Log("dragbar width: " + ex.Message); }
        }

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint flags);

        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_NOZORDER = 0x0004;
        private const uint SWP_NOACTIVATE = 0x0010;

        private bool _dragging;
        private IntPtr _hwnd;
        private PointInt32 _dragOrigin;
        private double _dragPtrX, _dragPtrY;
        private double _dragScale = 1.0;
        private double _lastBarW = double.NaN;

        /// <summary>网页顶栏空白处按下：由外壳跟随指针移动窗口（不依赖系统模态拖拽循环，WebView 下更跟手）。</summary>
        private void DragStart(double x, double y)
        {
            try
            {
                if (AppWindow.Presenter is OverlappedPresenter p && p.State == OverlappedPresenterState.Maximized)
                    p.Restore();
                _hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
                uint dpi = GetDpiForWindow(_hwnd);
                _dragScale = dpi > 0 ? dpi / 96.0 : 1.0;
                _dragOrigin = AppWindow.Position;
                _dragPtrX = x; _dragPtrY = y;
                _dragging = true;
                /* 留痕：用户反馈过"窗口自动移出屏幕"，之前拖拽全程无日志，
                 * 出事后根本查不出是不是拖拽造成的。 */
                App.Log($"dragstart: 窗口=({_dragOrigin.X},{_dragOrigin.Y}) 指针=({x:0},{y:0}) dpi={dpi} scale={_dragScale:0.##}");
            }
            catch (Exception ex) { App.Log("drag start: " + ex.Message); }
        }

        private void DragMove(double x, double y)
        {
            if (!_dragging) return;
            try
            {
                int dx = (int)Math.Round((x - _dragPtrX) * _dragScale);
                int dy = (int)Math.Round((y - _dragPtrY) * _dragScale);
                SetWindowPos(_hwnd, IntPtr.Zero, _dragOrigin.X + dx, _dragOrigin.Y + dy, 0, 0,
                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
                ClampToScreen();   // 拖到屏幕边缘就停住，别让窗口跑出去回不来
            }
            catch (Exception ex) { App.Log("drag move: " + ex.Message); }
        }

        private void DragEnd()
        {
            if (!_dragging) return;
            try
            {
                var p = AppWindow.Position;
                App.Log($"dragend: 窗口=({p.X},{p.Y})");
            }
            catch { }
            _dragging = false;
        }

        /// <summary>双击顶栏空白处：最大化 / 还原。</summary>
        private void ToggleMaximize()
        {
            try
            {
                if (AppWindow.Presenter is OverlappedPresenter p)
                {
                    if (p.State == OverlappedPresenterState.Maximized) p.Restore();
                    else p.Maximize();
                }
            }
            catch (Exception ex) { App.Log("maximize: " + ex.Message); }
        }

        [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

        /// <summary>去掉窗口最顶那条 1px 亮边框：DWM 边框颜色与标题栏保持一致，并声明深色窗口。</summary>
        private void ApplyFrame(bool dark, Color bar)
        {
            try
            {
                var hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
                int useDark = dark ? 1 : 0;
                DwmSetWindowAttribute(hwnd, 20, ref useDark, sizeof(int)); // DWMWA_USE_IMMERSIVE_DARK_MODE
                int bgr = bar.R | (bar.G << 8) | (bar.B << 16);
                DwmSetWindowAttribute(hwnd, 34, ref bgr, sizeof(int));     // DWMWA_BORDER_COLOR
            }
            catch (Exception ex) { App.Log("frame: " + ex.Message); }
        }

        private void BringToFront()
        {
            try
            {
                var hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
                SetForegroundWindow(hwnd);
            }
            catch { }
        }

        private void CenterOnScreen(int w, int h)
        {
            try
            {
                var before = AppWindow.Position;
                var area = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Primary).WorkArea;
                var nx = area.X + (area.Width - w) / 2;
                var ny = area.Y + (area.Height - h) / 2;
                AppWindow.Move(new PointInt32(nx, ny));
                /* 留一行日志：用户反馈过"窗口自动跑出屏幕"，之前这里 try/catch 全吞了，
                 * 出了问题完全查不到。记下 move 前后位置与工作区，下次能对账。 */
                App.Log($"center: 窗口 ({before.X},{before.Y}) → ({nx},{ny}) | workarea {area.X},{area.Y} {area.Width}x{area.Height}");
            }
            catch (Exception ex) { App.Log("center fail: " + ex.Message); }
        }

        /// <summary>
        /// 把窗口拉回屏幕可见区域。
        /// 用户反馈：窗口「往左下角挪然后移出屏幕」——拖拽时没有边界限制，
        /// 加上 DPI 换算误差 / 多屏，一不小心就拖到屏幕外，再也点不回来。
        /// 这里用工作区（WorkArea）做边界：至少让一整块窗口留在屏幕内。
        /// 启动时也调一次（万一上次退出时位置就在屏幕外）。
        /// </summary>
        private void ClampToScreen()
        {
            try
            {
                var wa = AppWindow;
                var pos = wa.Position;
                var size = wa.Size;

                // 优先用窗口当前所在的显示器；找不到（窗口完全在屏幕外）就退回主屏
                DisplayArea area;
                try { area = DisplayArea.GetFromWindowId(wa.Id, DisplayAreaFallback.Primary); }
                catch { area = DisplayArea.Primary; }
                var wk = (area ?? DisplayArea.Primary).WorkArea;

                // 保证窗口有 120px 在屏幕内（标题栏能抓到就行），不能整个跑出去
                const int keepW = 120, keepH = 60;
                int minX = wk.X - size.Width + keepW;
                int maxX = wk.X + wk.Width - keepW;
                int minY = wk.Y;
                int maxY = wk.Y + wk.Height - keepH;

                // 小屏幕上可能 min > max（窗口比工作区还宽）→ 直接钳到能用的一侧
                if (minX > maxX) { minX = maxX = wk.X; }
                if (minY > maxY) minY = maxY = wk.Y;

                int nx = Math.Clamp(pos.X, minX, maxX);
                int ny = Math.Clamp(pos.Y, minY, maxY);
                if (nx != pos.X || ny != pos.Y)
                {
                    App.Log($"clamp: 窗口位置 ({pos.X},{pos.Y}) 越界，拉回到 ({nx},{ny})");
                    wa.Move(new PointInt32(nx, ny));
                }
            }
            catch (Exception ex) { App.Log("clamp: " + ex.Message); }
        }

        private async Task BootAsync()
        {
            Splash.Visibility = Visibility.Visible;
            ErrorPanel.Visibility = Visibility.Collapsed;
            Web.Visibility = Visibility.Collapsed;
            SplashText.Text = "正在启动本地播放引擎…";
            App.Log("BootAsync begin");

            var ok = await _engine.StartAsync();
            if (!ok)
            {
                ShowError("本地播放引擎启动失败。请确认程序目录下的 engine 文件夹完整（包含 node.exe 与 server.js）。");
                return;
            }
            SplashText.Text = "正在加载界面…";

            try
            {
                await InitWebViewAsync();
            }
            catch (Exception ex)
            {
                App.Log("webview init fail: " + ex);
                ShowError("界面组件初始化失败：" + ex.Message);
            }
        }

        private async Task InitWebViewAsync()
        {
            var udf = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "OrangeJuiceMusic", "WebView2");
            Directory.CreateDirectory(udf);

            if (Web.CoreWebView2 == null)
            {
                // WebView2 支持用环境变量指定用户数据目录与浏览器参数（兼容任意版本投影）
                Environment.SetEnvironmentVariable("WEBVIEW2_USER_DATA_FOLDER", udf);
                var args = "--autoplay-policy=no-user-gesture-required --disable-features=msWebOOUI,msPdfOOUI,TranslateUI";
                // 仅调试用：设 CZ_DEBUG=1 时开远程调试端口，便于后台自动化验证界面（正式运行不启用）
                if (Environment.GetEnvironmentVariable("CZ_DEBUG") == "1") args += " --remote-debugging-port=9333";
                Environment.SetEnvironmentVariable("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", args);
                await Web.EnsureCoreWebView2Async();

                var core = Web.CoreWebView2;
                core.Settings.AreDefaultContextMenusEnabled = false;   // 右键菜单用应用自己的
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.AreBrowserAcceleratorKeysEnabled = true;
                core.Settings.IsZoomControlEnabled = false;

                // 系统媒体控制：键盘媒体键 / 耳机线控 → 转发给网页播放器
                try { InitSMTC(core); }
                catch (Exception ex) { App.Log("smtc init: " + ex.Message); }

                core.NewWindowRequested += (s, e) =>
                {
                    e.Handled = true;
                    try { core.Navigate(e.Uri); } catch { }
                };
                // 网页消息：拖动窗口 / 皮肤联动
                core.WebMessageReceived += (s, e) =>
                {
                    try
                    {
                        var json = e.WebMessageAsJson ?? "";
                        string type = "";
                        double x = 0, y = 0;
                        try
                        {
                            using var doc = System.Text.Json.JsonDocument.Parse(json);
                            var root = doc.RootElement;
                            if (root.TryGetProperty("type", out var t) && t.ValueKind == System.Text.Json.JsonValueKind.String)
                                type = t.GetString() ?? "";
                            if (root.TryGetProperty("x", out var px) && px.ValueKind == System.Text.Json.JsonValueKind.Number) x = px.GetDouble();
                            if (root.TryGetProperty("y", out var py) && py.ValueKind == System.Text.Json.JsonValueKind.Number) y = py.GetDouble();
                        }
                        catch (Exception ex) { App.Log("msg parse: " + ex.Message); }

                        switch (type)
                        {
                            case "dragstart": DragStart(x, y); return;
                            case "dragmove": DragMove(x, y); return;   // 直接执行，避免排队造成的延迟
                            case "dragend": DragEnd(); return;
                            case "dragdbl": DispatcherQueue.TryEnqueue(ToggleMaximize); return;
                            // 用系统浏览器打开外链（如检查更新→下载 Release 安装包）
                            case "openUrl":
                            {
                                string url = "";
                                try
                                {
                                    using var du = System.Text.Json.JsonDocument.Parse(json);
                                    if (du.RootElement.TryGetProperty("url", out var up) && up.ValueKind == System.Text.Json.JsonValueKind.String) url = up.GetString() ?? "";
                                }
                                catch { }
                                if (System.Uri.TryCreate(url, System.UriKind.Absolute, out var uri) &&
                                    (uri.Scheme == "https" || uri.Scheme == "http"))
                                {
                                    try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo { FileName = url, UseShellExecute = true }); } catch (Exception ex) { App.Log("openUrl: " + ex.Message); }
                                }
                                return;
                            }
                            // 打开本地安装包（自动更新下载完成后）：ShellExecute 会弹 Windows 安装确认（UAC 不可绕过）
                            // 网页把「关闭行为」偏好同步给外壳（外壳关闭时要立刻读到，不能等防抖写盘）
                            case "closePref":
                            {
                                string act = "ask"; bool dontAsk = false;
                                try
                                {
                                    using var dp = System.Text.Json.JsonDocument.Parse(json);
                                    var rp = dp.RootElement;
                                    if (rp.TryGetProperty("action", out var av) && av.ValueKind == System.Text.Json.JsonValueKind.String) act = av.GetString() ?? "ask";
                                    if (rp.TryGetProperty("dontAsk", out var dv)) dontAsk = dv.ValueKind == System.Text.Json.JsonValueKind.True;
                                }
                                catch { }
                                SaveClosePref(act, dontAsk);
                                return;
                            }
                            // 偏好设置里改了全局快捷键：立刻重新注册，回执给网页（被占用/格式错误时提示用户）
                            // 录制时（suspend:true）则先停掉全局热键并装键盘钩子，见 StartKeyCapture。
                            case "hotkeys":
                            {
                                bool hkEn = true, capture = false, suspend = false; string hkPP = "", hkPv = "", hkNx = "";
                                try
                                {
                                    using var dh = System.Text.Json.JsonDocument.Parse(json);
                                    var rh = dh.RootElement;
                                    if (rh.TryGetProperty("enabled", out var e1)) hkEn = e1.ValueKind != System.Text.Json.JsonValueKind.False;
                                    if (rh.TryGetProperty("capture", out var e5)) capture = e5.ValueKind == System.Text.Json.JsonValueKind.True;
                                    if (rh.TryGetProperty("suspend", out var e6)) suspend = e6.ValueKind == System.Text.Json.JsonValueKind.True;
                                    if (rh.TryGetProperty("playPause", out var e2) && e2.ValueKind == System.Text.Json.JsonValueKind.String) hkPP = e2.GetString() ?? "";
                                    if (rh.TryGetProperty("prev", out var e3) && e3.ValueKind == System.Text.Json.JsonValueKind.String) hkPv = e3.GetString() ?? "";
                                    if (rh.TryGetProperty("next", out var e4) && e4.ValueKind == System.Text.Json.JsonValueKind.String) hkNx = e4.GetString() ?? "";
                                }
                                catch (Exception ex) { App.Log("hotkeys parse: " + ex.Message); }

                                if (suspend)
                                {
                                    // 录制中：先停掉全局热键（不然按到已注册的组合会被 WM_HOTKEY 抢走），再装键盘钩子
                                    try { _hotkeys?.Apply(false, "", "", ""); } catch { }
                                    if (capture) StartKeyCapture();
                                    App.Log("hotkeys <- web: 录制中 capture=" + capture);
                                    return;
                                }

                                // 非录制消息（保存/取消录制/开关/恢复默认）：先卸钩子再按新配置注册
                                EndKeyCapture();
                                var hkRes = ApplyHotkeys(hkEn, hkPP, hkPv, hkNx);
                                App.Log("hotkeys <- web: enabled=" + hkEn + " pp=[" + hkPP + "] prev=[" + hkPv + "] next=[" + hkNx + "] → " + hkRes);
                                if (hkRes != null)
                                    _ = CoreWebView2Execute("window.__hotkeyResult && window.__hotkeyResult(" + hkRes + ")");
                                return;
                            }
                            case "openLocal":
                            {
                                string fp = "";
                                try
                                {
                                    using var du = System.Text.Json.JsonDocument.Parse(json);
                                    if (du.RootElement.TryGetProperty("path", out var pp) && pp.ValueKind == System.Text.Json.JsonValueKind.String) fp = pp.GetString() ?? "";
                                }
                                catch { }
                                if (!string.IsNullOrEmpty(fp) && System.IO.File.Exists(fp))
                                {
                                    try
                                    {
                                        System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo { FileName = fp, UseShellExecute = true });
                                        App.Log("openLocal: " + fp);
                                    }
                                    catch (Exception ex) { App.Log("openLocal: " + ex.Message); }
                                }
                                else App.Log("openLocal: 文件不存在 " + fp);
                                return;
                            }
                            // 自动更新：安装包已交给系统后主动退出，避免本进程占用旧包文件导致覆盖安装失败
                            case "quitApp":
                                App.Log("quitApp: 自动更新，准备退出");
                                /* 必须先把 _reallyExit 设 true 再 Close()。
                                 * 否则 OnAppWindowClosing 会按用户的「关闭行为」偏好行事：
                                 * 设成「最小化到托盘」时，Close() 会被 Cancel 掉，窗口只是隐藏，
                                 * 进程继续跑 → 新安装包装不上、重启后还是旧版。
                                 * 这里用 DispatcherQueue 包一层，保证设标记和关闭在同一线程顺序执行。 */
                                DispatcherQueue.TryEnqueue(() =>
                                {
                                    _reallyExit = true;
                                    try { Close(); } catch { }
                                });
                                return;
                            case "theme":
                                bool dark = json.IndexOf("\"light\"", StringComparison.OrdinalIgnoreCase) < 0;
                                App.Log("skin <- web: " + (dark ? "dark" : "light"));
                                DispatcherQueue.TryEnqueue(() => ApplySkin(dark));
                                return;
                            // 桌面歌词开关：网页里点「开启/关闭」
                            case "lyricToggle":
                                bool on = json.IndexOf("\"on\":true", StringComparison.OrdinalIgnoreCase) >= 0;
                                App.Log("lyricToggle 收到 on=" + on);
                                DispatcherQueue.TryEnqueue(() =>
                                {
                                    try { ToggleDesktopLyric(on); }
                                    catch (Exception ex) { App.Log("lyricToggle 执行异常 " + ex.Message); }
                                });
                                return;
                            // 桌面歌词内容：网页推送「当前句 + 下一句 + 演唱进度」
                            case "lyricLines":
                            {
                                string cur = "", nxt = "";
                                double prog = 0;
                                try
                                {
                                    using var doc2 = System.Text.Json.JsonDocument.Parse(json);
                                    var r2 = doc2.RootElement;
                                    if (r2.TryGetProperty("cur", out var c) && c.ValueKind == System.Text.Json.JsonValueKind.String) cur = c.GetString() ?? "";
                                    if (r2.TryGetProperty("next", out var n) && n.ValueKind == System.Text.Json.JsonValueKind.String) nxt = n.GetString() ?? "";
                                    if (r2.TryGetProperty("progress", out var pg) && pg.ValueKind == System.Text.Json.JsonValueKind.Number) prog = pg.GetDouble();
                                }
                                catch { }
                                _lyric.SetLines(cur, nxt, prog);   // 直接推给管道，不需要 UI 线程
                                return;
                            }
                            // 桌面歌词样式：字号 / 透明度 / 单双行 / 锁定
                            case "lyricStyle":
                            {
                                double fs = 30, op = 1;
                                bool two = true, locked = false;
                                int tr = 255, tg = 255, tb = 255, lr = 255, lg = 193, lb = 60;
                                try
                                {
                                    using var doc3 = System.Text.Json.JsonDocument.Parse(json);
                                    var r3 = doc3.RootElement;
                                    if (r3.TryGetProperty("fontSize", out var a) && a.ValueKind == System.Text.Json.JsonValueKind.Number) fs = a.GetDouble();
                                    if (r3.TryGetProperty("opacity", out var b) && b.ValueKind == System.Text.Json.JsonValueKind.Number) op = b.GetDouble();
                                    if (r3.TryGetProperty("twoLines", out var d2)) two = d2.ValueKind == System.Text.Json.JsonValueKind.True;
                                    if (r3.TryGetProperty("locked", out var l2)) locked = l2.ValueKind == System.Text.Json.JsonValueKind.True;
                                    // 颜色以 #RRGGBB 传入
                                    if (r3.TryGetProperty("textColor", out var tc) && tc.ValueKind == System.Text.Json.JsonValueKind.String)
                                        ParseHex(tc.GetString(), out tr, out tg, out tb);
                                    if (r3.TryGetProperty("litColor", out var lc) && lc.ValueKind == System.Text.Json.JsonValueKind.String)
                                        ParseHex(lc.GetString(), out lr, out lg, out lb);
                                }
                                catch { }
                                _lyric.ApplyStyle(fs, op, two, locked, tr, tg, tb, lr, lg, lb);
                                return;
                            }
                            // 系统媒体中心：网页推送播放状态/歌曲元数据
                            case "mediaState":
                            {
                                bool playing = false;
                                string title = "", artist = "", cover = "";
                                double pos = 0, dur = 0;
                                try
                                {
                                    using var dm = System.Text.Json.JsonDocument.Parse(json);
                                    var rm = dm.RootElement;
                                    if (rm.TryGetProperty("playing", out var pl)) playing = pl.ValueKind == System.Text.Json.JsonValueKind.True;
                                    if (rm.TryGetProperty("title", out var ti) && ti.ValueKind == System.Text.Json.JsonValueKind.String) title = ti.GetString() ?? "";
                                    if (rm.TryGetProperty("artist", out var ar) && ar.ValueKind == System.Text.Json.JsonValueKind.String) artist = ar.GetString() ?? "";
                                    if (rm.TryGetProperty("cover", out var cv) && cv.ValueKind == System.Text.Json.JsonValueKind.String) cover = cv.GetString() ?? "";
                                    if (rm.TryGetProperty("position", out var ps) && ps.ValueKind == System.Text.Json.JsonValueKind.Number) pos = ps.GetDouble();
                                    if (rm.TryGetProperty("duration", out var du) && du.ValueKind == System.Text.Json.JsonValueKind.Number) dur = du.GetDouble();
                                }
                                catch (Exception ex) { App.Log("mediaState parse: " + ex.Message); }
                                DispatcherQueue.TryEnqueue(() => UpdateSMTC(playing, title, artist, cover, pos, dur));
                                return;
                            }
                        }
                    }
                    catch (Exception ex) { App.Log("web message: " + ex.Message); }
                };
                core.ProcessFailed += (s, e) =>
                {
                    App.Log("webview process failed: " + e.ProcessFailedKind);
                    if (!_closing) DispatcherQueue.TryEnqueue(async () => { await Task.Delay(800); try { core.Reload(); } catch { } });
                };
                core.NavigationCompleted += async (s, e) =>
                {
                    App.Log("navigation completed ok=" + e.IsSuccess);
                    if (e.IsSuccess)
                    {
                        Splash.Visibility = Visibility.Collapsed;
                        Web.Visibility = Visibility.Visible;
                        BringToFront();
                        StartLyricClosedWatcher(core);
                        try
                        {
                            // 启动自检：图标/主题/列表数 + 搜索框能不能被点到并拿到焦点
                            // （“打不了字”这类问题先看这一行：inputHit 必须是 searchInput）
                            var probe = await core.ExecuteScriptAsync(
                                "(function(){try{var l=document.querySelector('.logo-name');" +
                                "var i=document.getElementById('searchInput');var hit=null,foc=false;" +
                                "if(i){var r=i.getBoundingClientRect();" +
                                "var e2=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);" +
                                "hit=e2?(e2.id||e2.tagName):null;" +
                                "i.focus();foc=(document.activeElement===i);i.blur();" +
                                "var sp=document.getElementById('suggestPanel');if(sp)sp.classList.remove('show');}" +
                                "return JSON.stringify({title:document.title,brand:l?l.textContent:''," +
                                "rows:document.querySelectorAll('.song-card,.song-row').length," +
                                "theme:document.documentElement.dataset.theme," +
                                "inputHit:hit,focusOk:foc});}catch(err){return 'probe error: '+err.message;}})()");
                            App.Log("ui probe " + probe);
                        }
                        catch (Exception ex) { App.Log("ui probe fail " + ex.Message); }
                    }
                    else
                    {
                        ShowError("界面加载失败（" + e.WebErrorStatus + "），可点重试。");
                    }
                };
            }

            Web.Visibility = Visibility.Visible;
            Web.Source = new Uri(_engine.BaseUrl);
            App.Log("navigate " + _engine.BaseUrl);
        }

        /// <summary>读取上次保存的皮肤（library.json 里的 settings.theme）。</summary>
        private static bool ReadThemePref()
        {
            try
            {
                var p = Path.Combine(EngineHost.DataDir, "library.json");
                if (!File.Exists(p)) return true;
                using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(p));
                if (doc.RootElement.TryGetProperty("settings", out var s) &&
                    s.TryGetProperty("theme", out var t) &&
                    t.ValueKind == System.Text.Json.JsonValueKind.String &&
                    string.Equals(t.GetString(), "light", StringComparison.OrdinalIgnoreCase))
                    return false;
            }
            catch (Exception ex) { App.Log("read theme: " + ex.Message); }
            return true;
        }

        private static Color C(string hex)
        {
            hex = hex.TrimStart('#');
            return Color.FromArgb(255,
                Convert.ToByte(hex.Substring(0, 2), 16),
                Convert.ToByte(hex.Substring(2, 2), 16),
                Convert.ToByte(hex.Substring(4, 2), 16));
        }

        /// <summary>整窗 / 启动页 / 窗口按钮随网页皮肤切换（顶部已无独立标题栏）。</summary>
        private void ApplySkin(bool dark)
        {
            var barColor = C(dark ? "#13100D" : "#FFFFFF");
            try
            {
                RootGrid.Background = new SolidColorBrush(barColor);

                // 启动页 / 错误页
                var splashBg = new SolidColorBrush(barColor);
                Splash.Background = splashBg;
                ErrorPanel.Background = new SolidColorBrush(barColor);
                SplashTitle.Foreground = new SolidColorBrush(C(dark ? "#FFF3E4" : "#221B16"));
                SplashText.Foreground = new SolidColorBrush(C(dark ? "#9E9086" : "#8B7D74"));
                ErrorTitle.Foreground = new SolidColorBrush(C(dark ? "#FFF3E4" : "#221B16"));
                ErrorText.Foreground = new SolidColorBrush(C(dark ? "#B8A89B" : "#6F6157"));

                try { RootGrid.RequestedTheme = dark ? ElementTheme.Dark : ElementTheme.Light; }
                catch (Exception ex) { App.Log("requested theme: " + ex.Message); }

                var tb = AppWindow.TitleBar;
                tb.ButtonBackgroundColor = Colors.Transparent;
                tb.ButtonInactiveBackgroundColor = Colors.Transparent;
                tb.ButtonForegroundColor = C(dark ? "#E9E0D8" : "#3A2F28");
                tb.ButtonInactiveForegroundColor = C(dark ? "#8A7E76" : "#A99C92");
                tb.ButtonHoverBackgroundColor = dark ? Color.FromArgb(34, 255, 255, 255) : Color.FromArgb(26, 0, 0, 0);
                tb.ButtonPressedBackgroundColor = dark ? Color.FromArgb(60, 255, 255, 255) : Color.FromArgb(51, 0, 0, 0);
                tb.ButtonHoverForegroundColor = C(dark ? "#FFFFFF" : "#171310");

                ApplyFrame(dark, barColor);

                App.Log("skin applied: " + (dark ? "dark" : "light"));
            }
            catch (Exception ex) { App.Log("apply skin: " + ex.Message); }
        }

        /* ---------- 系统媒体控制（SMTC）----------
         * 借 MediaPlayer 自带的 SystemMediaTransportControls 接入 Windows 媒体键 / 耳机线控。
         * 播放器本体在网页 <audio>，MediaPlayer 不真正出声，只负责：
         *   ① 展示系统媒体中心的歌名/歌手/封面/进度；② 把按键事件转发给网页。 */
        private void InitSMTC(CoreWebView2 core)
        {
            _smtcPlayer = new MediaPlayer();
            _smtc = _smtcPlayer.SystemMediaTransportControls;
            _smtc.IsEnabled = true;
            _smtc.IsPlayEnabled = true;
            _smtc.IsPauseEnabled = true;
            _smtc.IsNextEnabled = true;
            _smtc.IsPreviousEnabled = true;
            _smtc.ButtonPressed += async (s, e) =>
            {
                string fn = "";
                switch (e.Button)
                {
                    case SystemMediaTransportControlsButton.Play: fn = "play"; break;
                    case SystemMediaTransportControlsButton.Pause: fn = "pause"; break;
                    case SystemMediaTransportControlsButton.Next: fn = "next"; break;
                    case SystemMediaTransportControlsButton.Previous: fn = "prev"; break;
                    default: return;
                }
                App.Log("smtc key: " + fn);
                try
                {
                    await core.ExecuteScriptAsync("window.__mediaKey && window.__mediaKey('" + fn + "')");
                }
                catch (Exception ex) { App.Log("smtc dispatch: " + ex.Message); }
            };
            App.Log("smtc initialized");
        }

        /// <summary>网页播放状态变化时调用，同步到系统媒体中心。</summary>
        private async void UpdateSMTC(bool playing, string title, string artist, string coverUrl, double positionSec, double durationSec)
        {
            if (_smtc == null) return;
            try
            {
                _smtc.PlaybackStatus = playing ? MediaPlaybackStatus.Playing : MediaPlaybackStatus.Paused;
                var disp = _smtc.DisplayUpdater;
                disp.Type = MediaPlaybackType.Music;
                disp.MusicProperties.Title = title ?? "";
                disp.MusicProperties.Artist = artist ?? "";
                disp.MusicProperties.AlbumTitle = "";
                if (!string.IsNullOrEmpty(coverUrl))
                {
                    try
                    {
                        var uri = new Uri(new Uri(Web.CoreWebView2.Source), coverUrl.StartsWith("/") ? coverUrl.Substring(1) : coverUrl);
                        disp.Thumbnail = RandomAccessStreamReference.CreateFromUri(uri);
                    }
                    catch { }
                }
                disp.Update();
                var timeline = _smtcPlayer.PlaybackSession;
                if (timeline != null && durationSec > 0)
                {
                    try
                    {
                        var pos = TimeSpan.FromSeconds(Math.Max(0, positionSec));
                        var dur = TimeSpan.FromSeconds(durationSec);
                        if (timeline.Position < pos - TimeSpan.FromSeconds(1) || timeline.Position > pos + TimeSpan.FromSeconds(1)) timeline.Position = pos;
                        if (timeline.NaturalDuration != dur) { /* 只读属性，忽略 */ }
                    }
                    catch { }
                }
            }
            catch (Exception ex) { App.Log("smtc update: " + ex.Message); }
            await Task.CompletedTask;
        }

        private void ShowError(string msg)
        {
            ErrorText.Text = msg;
            ErrorPanel.Visibility = Visibility.Visible;
            Splash.Visibility = Visibility.Collapsed;
            Web.Visibility = Visibility.Collapsed;
            App.Log("show error: " + msg);
        }

        private async void OnRetry(object sender, RoutedEventArgs e)
        {
            ErrorPanel.Visibility = Visibility.Collapsed;
            _engine.Dispose();
            await BootAsync();
        }

        private void OnOpenLog(object sender, RoutedEventArgs e)
        {
            try
            {
                var dir = Path.GetDirectoryName(App.LogPath);
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo
                {
                    FileName = "explorer.exe",
                    Arguments = "\"" + dir + "\"",
                    UseShellExecute = true
                });
            }
            catch { }
        }

        /// <summary>
        /// 轮询「歌词窗口被右键关闭」的标记，发现就通知网页把「词」按钮复位。
        /// 为什么用文件：窗口那时已经销毁，管道连不上，只能落盘通信。
        /// </summary>
        private void StartLyricClosedWatcher(Microsoft.Web.WebView2.Core.CoreWebView2 core)
        {
            LyricHost.ClearClosedFlag();
            var t = new System.Threading.Thread(() =>
            {
                while (!_closing)
                {
                    try
                    {
                        if (LyricHost.ConsumeClosedFlag())
                        {
                            _lyricOn = false;
                        if (_tray != null) _tray.LyricChecked = false;
                            DispatcherQueue.TryEnqueue(async () =>
                            {
                                try
                                {
                                    await core.ExecuteScriptAsync("window.__onDlClosed && window.__onDlClosed();");
                                    App.Log("lyric: 检测到窗口被关闭，已通知界面复位");
                                }
                                catch { }
                            });
                        }
                    }
                    catch { }
                    System.Threading.Thread.Sleep(600);
                }
            })
            { IsBackground = true, Name = "lyric-closed-watch" };
            t.Start();
        }

        /// <summary>开关桌面歌词窗口。开着就显示，关着就销毁。</summary>
        private void ToggleDesktopLyric(bool on)
        {
            try
            {
                if (on)
                {
                    if (_lyric.Start())
                    {
                        _lyricOn = true;
                        if (_tray != null) _tray.LyricChecked = true;
                        // 起来后立刻把样式与当前歌词补推一次（含用户自定义的两种颜色）
                        var s = ReadDlStyleFull();
                        _lyric.ApplyStyle(s.fs, s.op, s.two, s.locked, s.tr, s.tg, s.tb, s.lr, s.lg, s.lb);
                    }
                    else
                    {
                        _lyricOn = false;
                        if (_tray != null) _tray.LyricChecked = false;
                        App.Log("desktop lyric: 启动 LyricHost 失败");
                    }
                }
                else
                {
                    _lyricOn = false;
                    if (_tray != null) _tray.LyricChecked = false;
                    try { _lyric.Stop(); } catch { }
                }
                App.Log("desktop lyric: " + (on ? "on" : "off"));
            }
            catch (Exception ex) { App.Log("desktop lyric fail: " + ex.Message); }
        }

        /// <summary>从 library.json 读桌面歌词样式（窗口刚建出来时用它初始化）。</summary>
        private (double fs, double op, bool two, bool locked) ReadDlStyle()
        {
            var s = ReadDlStyleFull();
            return (s.fs, s.op, s.two, s.locked);
        }

        /// <summary>读全套歌词样式（含两种颜色），窗口刚建出来时用它初始化。</summary>
        private (double fs, double op, bool two, bool locked, int tr, int tg, int tb, int lr, int lg, int lb) ReadDlStyleFull()
        {
            double fs = 30, op = 1; bool two = true, locked = false;
            int tr = 255, tg = 255, tb = 255, lr = 255, lg = 193, lb = 60;
            try
            {
                var p = Path.Combine(EngineHost.DataDir, "library.json");
                if (!File.Exists(p)) return (fs, op, two, locked, tr, tg, tb, lr, lg, lb);
                using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(p));
                if (doc.RootElement.TryGetProperty("settings", out var st) &&
                    st.TryGetProperty("desktopLyric", out var d))
                {
                    if (d.TryGetProperty("fontSize", out var a) && a.ValueKind == System.Text.Json.JsonValueKind.Number) fs = a.GetDouble();
                    if (d.TryGetProperty("opacity", out var b) && b.ValueKind == System.Text.Json.JsonValueKind.Number) op = b.GetDouble();
                    if (d.TryGetProperty("twoLines", out var c)) two = c.ValueKind != System.Text.Json.JsonValueKind.False;
                    if (d.TryGetProperty("locked", out var e)) locked = e.ValueKind == System.Text.Json.JsonValueKind.True;
                    if (d.TryGetProperty("textColor", out var tc) && tc.ValueKind == System.Text.Json.JsonValueKind.String)
                        ParseHex(tc.GetString(), out tr, out tg, out tb);
                    if (d.TryGetProperty("litColor", out var lc) && lc.ValueKind == System.Text.Json.JsonValueKind.String)
                        ParseHex(lc.GetString(), out lr, out lg, out lb);
                }
            }
            catch { }
            return (fs, op, two, locked, tr, tg, tb, lr, lg, lb);
        }

        /// <summary>#RRGGBB → RGB 分量。解析失败时保持传入值不变。</summary>
        private static void ParseHex(string hex, out int r, out int g, out int b)
        {
            r = 255; g = 255; b = 255;
            if (string.IsNullOrEmpty(hex)) return;
            var h = hex.TrimStart('#');
            if (h.Length != 6) return;
            try
            {
                r = Convert.ToInt32(h.Substring(0, 2), 16);
                g = Convert.ToInt32(h.Substring(2, 2), 16);
                b = Convert.ToInt32(h.Substring(4, 2), 16);
            }
            catch { r = 255; g = 255; b = 255; }
        }

        private void OnClosed(object sender, WindowEventArgs args)
        {
            if (_closedDone) return;      // 防重入：Exit() 与 Close() 可能都触发
            _closedDone = true;
            _closing = true;
            App.Log("window closed, stopping engine");
            try { if (_smtc != null) { _smtc.IsEnabled = false; _smtc = null; } } catch { }
            try { _smtcPlayer?.Dispose(); } catch { }
            try { EndKeyCapture(); _keyCapture?.Dispose(); _keyCapture = null; } catch { }
            try { _hotkeys?.Dispose(); _hotkeys = null; } catch { }
            try { _lyric.Dispose(); } catch { }
            _engine.Dispose();
            // 释放单实例互斥量：窗口真正关掉后，下一次启动才能拿到它。
            // 不释放的话，窗口隐藏到托盘后进程还活着，再点快捷方式会被
            // 「已有实例在运行」挡回来（用户反馈的"经常启动不了"）。
            App.ReleaseSingleInstance();

            /* 兜底：正常退出时 Exit() 会结束消息循环让进程自然结束。
             * 但万一有 WebView2 / 托盘 / 歌词窗口的 COM 对象拖着不放，
             * 进程可能卡在退出阶段不退。这里延时 4 秒检查，如果还活着就强制结束。 */
            _ = System.Threading.Tasks.Task.Run(async () =>
            {
                await System.Threading.Tasks.Task.Delay(4000);
                try { Environment.Exit(0); } catch { }
            });
        }
    }
}
