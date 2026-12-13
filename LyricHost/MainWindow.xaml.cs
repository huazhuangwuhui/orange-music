using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Text.Json;
using System.Windows;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;

namespace LyricHost;

/// <summary>
/// 桌面歌词窗口（WPF）。
///
/// 为什么用 WPF 而不是 WinUI 3 / 手写 Win32：
///   · WinUI 3 的 Window 内容层永远不透明，试过 Grid 透明、TransparentTintBackdrop(1.7 无)、
///     DWM 属性、清窗口类画刷、WS_EX_LAYERED 颜色键，全部失败（黑底或内容被抠掉）。
///   · WPF 的 AllowsTransparency=True + WindowStyle=None 是十几年的成熟方案，
///     逐像素 alpha 合成由 WPF 自己处理，真透明、不依赖颜色键、不会抠掉内容。
///
/// 通信：命名管道 CZ_LYRIC_HOST，主程序（橙汁音乐）往里写 JSON 行，本窗口读并刷新。
/// </summary>
public partial class MainWindow : Window
{
    private const string PIPENAME = "CZ_LYRIC_HOST";

    private string _cur = "";
    private string _next = "";
    private double _progress = 1;

    private double _fontSize = 30;
    private double _opacity = 1.0;
    private bool _twoLines = true;
    private bool _locked = false;

    public MainWindow()
    {
        InitializeComponent();

        Loaded += (s, e) =>
        {
            RestoreOrInitPosition();
            ApplyStyle();
            StartPipeServer();
        };

        // 拖动：未锁定时按住任意位置即可移动。松手后立刻记住位置，
        // 这样关闭再打开还是上次调好的地方（以前每次都回到默认位置）。
        MouseLeftButtonDown += (s, e) =>
        {
            if (_locked) return;
            try { DragMove(); } catch { }
            SavePosition();
        };
        LocationChanged += (s, e) => SavePositionDebounced();
        Closing += (s, e) => SavePosition();

        MouseRightButtonUp += (s, e) =>
        {
            // 右键：关闭歌词。先尽量通知主程序（写一个标记文件），主程序轮询到就复位按钮状态
            try
            {
                var dir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "OrangeJuiceMusic");
                Directory.CreateDirectory(dir);
                File.WriteAllText(Path.Combine(dir, "lyric_closed.flag"), DateTime.Now.Ticks.ToString());
            }
            catch { }
            Application.Current.Shutdown();
        };
    }

    /* ---------------- 位置记忆 ----------------
     * 用户把歌词拖到喜欢的位置后，关闭再打开要回到那里，而不是重置到屏幕底部。
     * 存到 %LOCALAPPDATA%\OrangeJuiceMusic\lyric_pos.txt，内容是 "left,top"。
     * 恢复时会做一次边界校验：显示器拔掉/分辨率变了导致坐标跑到屏幕外，就回退到默认位置。
     */
    private static string PosFile => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "OrangeJuiceMusic", "lyric_pos.txt");

    private System.Windows.Threading.DispatcherTimer _posTimer;

    /// <summary>恢复上次位置；没有记录或坐标已失效则用默认位置（底部居中）。</summary>
    private void RestoreOrInitPosition()
    {
        bool restored = false;
        try
        {
            if (File.Exists(PosFile))
            {
                var txt = File.ReadAllText(PosFile).Trim();
                var parts = txt.Split(',');
                if (parts.Length == 2
                    && double.TryParse(parts[0], out double l)
                    && double.TryParse(parts[1], out double t))
                {
                    // 边界校验：拖出可视区域（拔显示器/改分辨率）就认为坐标失效，
                    // 要求左上角至少落在主屏工作区内
                    var wa0 = SystemParameters.WorkArea;
                    bool visible = l >= wa0.Left - 200 && l <= wa0.Right - 60
                                && t >= wa0.Top - 100 && t <= wa0.Bottom - 30;
                    if (visible) { Left = l; Top = t; restored = true; }
                }
            }
        }
        catch { }

        if (!restored)
        {
            // 默认：底部居中，工作区上方留 90px
            var wa = SystemParameters.WorkArea;
            Left = wa.Left + (wa.Width - ActualWidth) / 2;
            Top = wa.Bottom - ActualHeight - 90;
            SavePosition();
        }
    }

    /// <summary>立刻保存当前位置。</summary>
    private void SavePosition()
    {
        try
        {
            if (double.IsNaN(Left) || double.IsNaN(Top)) return;
            var dir = Path.GetDirectoryName(PosFile);
            if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
            File.WriteAllText(PosFile, Math.Round(Left) + "," + Math.Round(Top));
        }
        catch { }
    }

    /// <summary>拖动过程中位置会连续变化，用 400ms 防抖避免频繁写盘。</summary>
    private void SavePositionDebounced()
    {
        try
        {
            if (_posTimer == null)
            {
                _posTimer = new System.Windows.Threading.DispatcherTimer
                {
                    Interval = TimeSpan.FromMilliseconds(400)
                };
                _posTimer.Tick += (s, e) => { _posTimer.Stop(); SavePosition(); };
            }
            _posTimer.Stop();
            _posTimer.Start();
        }
        catch { }
    }

    /* ---------- 样式 ---------- */

    private void ApplyStyle()
    {
        Line1Shadow.FontSize = _fontSize;
        Line1Base.FontSize = _fontSize;
        Line1Lit.FontSize = _fontSize;
        Line2.FontSize = Math.Max(12, _fontSize * 0.66);

        Line1Base.Opacity = _opacity;
        Line1Lit.Opacity = _opacity;
        Line1Shadow.Opacity = _opacity * 0.75;
        Line2.Opacity = _opacity * 0.85;

        Line2.Visibility = _twoLines ? Visibility.Visible : Visibility.Collapsed;
        Line1Grid.Visibility = Visibility.Visible;

        // 锁定后鼠标穿透：不接收点击
        IsHitTestVisible = !_locked;
    }

    private void SetText(string cur, string next, double progress)
    {
        cur ??= "";
        next ??= "";
        if (cur != _cur)
        {
            _cur = cur;
            Line1Shadow.Text = cur;
            Line1Base.Text = cur;
            Line1Lit.Text = cur;
            Line1Grid.Visibility = Visibility.Visible;
            UpdateLitDeferred();   // 新文本要等布局完成才能拿到正确宽度
        }
        if (next != _next)
        {
            _next = next;
            Line2.Text = next;
            Line2.Visibility = (_twoLines && !string.IsNullOrEmpty(next)) ? Visibility.Visible : Visibility.Collapsed;
        }
        _progress = Math.Max(0, Math.Min(1, progress));
        UpdateLit();
        RepositionIfNeeded();
    }

    /// <summary>按进度裁剪橙色高亮层的宽度，实现卡拉OK逐字效果。</summary>
    private void UpdateLit()
    {
        try
        {
            double w = Line1Base.ActualWidth;
            if (w <= 0 || double.IsNaN(w)) w = MeasureTextWidth();
            if (w <= 0) return;
            // 用完整文本宽度 × 进度做裁剪，未唱部分露出下面的白字
            LitClip.Rect = new Rect(0, 0, w * _progress, Line1Base.ActualHeight + 20);
        }
        catch { }
    }

    /// <summary>布局完成后重算一次裁剪，否则首次渲染时 ActualWidth 还是 0。</summary>
    private void UpdateLitDeferred()
    {
        Dispatcher.BeginInvoke(new Action(() =>
        {
            UpdateLit();
        }), DispatcherPriority.Loaded);
    }

    private double MeasureTextWidth()
    {
        try
        {
            var tf = new Typeface(Line1Base.FontFamily, Line1Base.FontStyle,
                Line1Base.FontWeight, Line1Base.FontStretch);
            var ft = new FormattedText(Line1Base.Text ?? "", System.Globalization.CultureInfo.CurrentCulture,
                FlowDirection.LeftToRight, tf, _fontSize, Brushes.White, 1.0);
            return ft.Width;
        }
        catch { return 0; }
    }

    /// <summary>文案变长导致窗口变大时，保持底部位置不跳。</summary>
    private void RepositionIfNeeded()
    {
        try
        {
            Dispatcher.BeginInvoke(new Action(() =>
            {
                var wa = SystemParameters.WorkArea;
                // 超出屏幕左右就夹回来
                if (Left + ActualWidth > wa.Right) Left = Math.Max(wa.Left, wa.Right - ActualWidth);
                if (Top + ActualHeight > wa.Bottom) Top = wa.Bottom - ActualHeight - 10;
            }), DispatcherPriority.Background);
        }
        catch { }
    }

    /* ---------- 命名管道：接收主程序推送 ---------- */

    private void StartPipeServer()
    {
        var t = new Thread(PipeLoop) { IsBackground = true, Name = "lyric-pipe" };
        t.Start();
    }

    private void PipeLoop()
    {
        while (true)
        {
            NamedPipeServerStream server = null;
            try
            {
                server = new NamedPipeServerStream(
                    PIPENAME, PipeDirection.In, 8,
                    PipeTransmissionMode.Byte, PipeOptions.None);
                server.WaitForConnection();

                using (var reader = new StreamReader(server, Encoding.UTF8, false, 1024, leaveOpen: true))
                {
                    string line;
                    while ((line = reader.ReadLine()) != null)
                    {
                        if (string.IsNullOrWhiteSpace(line)) continue;
                        HandleMessage(line);
                    }
                }
            }
            catch (Exception ex)
            {
                Log("pipe: " + ex.Message);
                Thread.Sleep(200);
            }
            finally
            {
                try { server?.Dispose(); } catch { }
            }
        }
    }

    private static void Log(string msg)
    {
        try
        {
            var dir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "OrangeJuiceMusic");
            Directory.CreateDirectory(dir);
            File.AppendAllText(Path.Combine(dir, "startup.log"),
                DateTime.Now.ToString("HH:mm:ss.fff") + "  [lyrichost] " + msg + "\r\n",
                Encoding.UTF8);
        }
        catch { }
    }

    private void HandleMessage(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            var r = doc.RootElement;
            string type = r.TryGetProperty("type", out var t) && t.ValueKind == JsonValueKind.String
                ? t.GetString() ?? "" : "";

            switch (type)
            {
                case "lines":
                {
                    string cur = r.TryGetProperty("cur", out var c) && c.ValueKind == JsonValueKind.String ? c.GetString() ?? "" : "";
                    string next = r.TryGetProperty("next", out var n) && n.ValueKind == JsonValueKind.String ? n.GetString() ?? "" : "";
                    double prog = r.TryGetProperty("progress", out var p) && p.ValueKind == JsonValueKind.Number ? p.GetDouble() : 1;
                    Dispatcher.BeginInvoke(new Action(() => SetText(cur, next, prog)));
                    break;
                }
                case "style":
                {
                    double fs = r.TryGetProperty("fontSize", out var a) && a.ValueKind == JsonValueKind.Number ? a.GetDouble() : _fontSize;
                    double op = r.TryGetProperty("opacity", out var b) && b.ValueKind == JsonValueKind.Number ? b.GetDouble() : _opacity;
                    bool two = !(r.TryGetProperty("twoLines", out var d) && d.ValueKind == JsonValueKind.False);
                    bool locked = r.TryGetProperty("locked", out var l) && l.ValueKind == JsonValueKind.True;
                    Dispatcher.BeginInvoke(new Action(() =>
                    {
                        _fontSize = Math.Max(14, Math.Min(56, fs));
                        _opacity = Math.Max(0.3, Math.Min(1, op));
                        _twoLines = two;
                        _locked = locked;
                        ApplyStyle();
                        UpdateLit();
                    }));
                    break;
                }
                case "quit":
                    Dispatcher.BeginInvoke(new Action(() => Application.Current.Shutdown()));
                    break;
                case "ping":
                    // 心跳，无需处理
                    break;
            }
        }
        catch { }
    }
}
