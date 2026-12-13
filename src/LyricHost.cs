using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Drawing;

namespace OrangeJuiceMusic
{
    /// <summary>
    /// 桌面歌词（零体积实现）。
    ///
    /// 历史：以前是一个独立的 WPF 进程 LyricHost.exe，自包含发布自带运行时 + WPF 框架，
    /// 136MB，占整个安装包 86%，境外更新下载慢到不可用。现在改成主进程内的一个
    /// Win32 分层窗口（WS_EX_LAYERED + UpdateLayeredWindow），直接 GDI+ 画字：
    ///   · 不新增任何依赖、不增大安装包（就是本文件几百行代码）；
    ///   · 真透明：逐像素 alpha 由 UpdateLayeredWindow 处理，没有黑底；
    ///   · 逐字高亮：按播放进度把"橙色那层"裁到左侧一段再叠上去。
    /// 对外接口（Start/Stop/SetLines/ApplyStyle/IsRunning）保持原样，主窗口代码不用改。
    /// </summary>
    internal sealed class LyricHost : IDisposable
    {
        /* ---------------- Win32 ---------------- */
        private const int WS_EX_LAYERED = 0x00080000;
        private const int WS_EX_TRANSPARENT = 0x00000020;
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const int WS_EX_TOPMOST = 0x00000008;
        private const int WS_EX_NOACTIVATE = 0x08000000;
        private const int GWL_EXSTYLE = -20;
        private const int SW_SHOWNOACTIVATE = 4;
        private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_NOACTIVATE = 0x0010;
        private const uint SWP_SHOWWINDOW = 0x0040;
        private const uint ULW_ALPHA = 0x00000002;
        private const byte AC_SRC_OVER = 0x00;
        private const byte AC_SRC_ALPHA = 0x01;
        private const uint WM_MOUSEACTIVATE = 0x0021;
        private const uint WM_DESTROY = 0x0002;
        private const int MA_NOACTIVATE = 3;
        private const int WM_NCHITTEST = 0x0084;
        private const int HTTRANSPARENT = -1;
        private const int HTCLIENT = 1;
        private const int WM_LBUTTONDOWN = 0x0201;
        private const int WM_MOUSEMOVE = 0x0200;
        private const int WM_LBUTTONUP = 0x0202;
        private const int WM_RBUTTONUP = 0x0205;
        private const uint MK_LBUTTON = 0x0001;

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT { public int X, Y; }

        [StructLayout(LayoutKind.Sequential)]
        private struct SIZE { public int cx, cy; }

        [StructLayout(LayoutKind.Sequential, Pack = 1)]
        private struct BLENDFUNCTION
        {
            public byte BlendOp, BlendFlags, SourceConstantAlpha, AlphaFormat;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT { public int Left, Top, Right, Bottom; }

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateWindowExW(int exStyle, string cls, string name, int style,
            int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool DestroyWindow(IntPtr h);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr h, int cmd);

        [DllImport("user32.dll")]
        private static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref POINT ptDst,
            ref SIZE size, IntPtr hdcSrc, ref POINT ptSrc, uint key, ref BLENDFUNCTION bf, uint flags);

        [DllImport("user32.dll")]
        private static extern int GetWindowLong(IntPtr h, int idx);

        [DllImport("user32.dll")]
        private static extern int SetWindowLong(IntPtr h, int idx, int val);

        [DllImport("user32.dll")]
        private static extern IntPtr GetDC(IntPtr h);

        [DllImport("user32.dll")]
        private static extern int ReleaseDC(IntPtr h, IntPtr dc);

        [DllImport("user32.dll")]
        private static extern bool GetCursorPos(out POINT p);

        [DllImport("user32.dll")]
        private static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);

        [DllImport("gdi32.dll")]
        private static extern IntPtr CreateCompatibleDC(IntPtr dc);

        [DllImport("gdi32.dll")]
        private static extern bool DeleteDC(IntPtr dc);

        [DllImport("gdi32.dll")]
        private static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);

        [DllImport("gdi32.dll")]
        private static extern bool DeleteObject(IntPtr obj);

        [DllImport("gdi32.dll")]
        private static extern IntPtr CreateDIBSection(IntPtr dc, ref BITMAPINFO bmi, uint usage,
            out IntPtr bits, IntPtr section, uint offset);

        [StructLayout(LayoutKind.Sequential)]
        private struct BITMAPINFOHEADER
        {
            public uint biSize;
            public int biWidth, biHeight;
            public ushort biPlanes, biBitCount;
            public uint biCompression, biSizeImage;
            public int biXPelsPerMeter, biYPelsPerMeter;
            public uint biClrUsed, biClrImportant;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct BITMAPINFO { public BITMAPINFOHEADER h; public uint c1, c2, c3; }

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern ushort RegisterClassW(ref WNDCLASS wc);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct WNDCLASS
        {
            public uint style;
            public IntPtr lpfnWndProc;
            public int cbClsExtra, cbWndExtra;
            public IntPtr hInstance, hIcon, hCursor, hbrBackground;
            public string lpszMenuName;
            public string lpszClassName;
        }

        private delegate IntPtr WndProcDelegate(IntPtr h, uint msg, IntPtr wp, IntPtr lp);

        /* ---------------- 状态 ---------------- */
        private const string WinClass = "OrangeJuiceLyricWnd";
        private static IntPtr _hwnd = IntPtr.Zero;
        private static WndProcDelegate _wndProc;   // 必须静态持有，否则委托被回收后回调崩溃

        private static string _cur = "", _next = "";
        private static double _progress = 1;
        private static double _fontSize = 30, _opacity = 1;
        private static bool _twoLines = true, _locked = false;
        private static bool _hover;          // 鼠标是否停在歌词上（决定要不要显示底板）
        // 用户可调的两套颜色：歌词底色（未播部分）与进度色（已播部分）
        private static int _textR = 255, _textG = 255, _textB = 255;
        private static int _litR = 255, _litG = 193, _litB = 60;
        private static int _winX, _winY;
        private static int _lastW, _lastH;
        private static bool _dragging;
        private static POINT _dragOrigin;

        public bool IsRunning => _hwnd != IntPtr.Zero;

        private static string AppDir => Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OrangeJuiceMusic");

        private static string PosFile => Path.Combine(AppDir, "lyric_pos.txt");

        /* ---------------- 启停 ---------------- */
        public bool Start()
        {
            if (IsRunning) return true;
            try
            {
                RegisterWindowClass();
                int w = 640, h = 110;
                // 先算好位置，创建时就放在最终坐标。
                // 坑：之前创建在 (0,0) 再用 SetWindowPos 挪走，但分层窗口的合成位置
                // 是由 UpdateLayeredWindow 的 ptDst 决定的，SetWindowPos 挪不动已合成的内容，
                // 结果就是"窗口句柄在、屏幕上看不见"。
                RestorePosition(w, h);
                _hwnd = CreateWindowExW(
                    WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE,
                    WinClass, "桌面歌词", unchecked((int)0x80000000) /* WS_POPUP */,
                    _winX, _winY, w, h, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
                if (_hwnd == IntPtr.Zero)
                {
                    App.Log("lyric: CreateWindowEx 失败 " + Marshal.GetLastWin32Error());
                    return false;
                }
                ApplyLockStyle();
                // 分层窗口必须先 UpdateLayeredWindow 才有内容，之后 ShowWindow 才看得见
                Render();
                ShowWindow(_hwnd, SW_SHOWNOACTIVATE);
                // 再显式置顶一次：WS_EX_TOPMOST 在部分环境下创建时不生效，
                // 会被后来的置顶窗口盖住，表现为"窗口在但看不见"
                SetWindowPos(_hwnd, HWND_TOPMOST, _winX, _winY, 0, 0,
                    SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
                Render();   // 置顶后再合成一次，确保内容跟上
                SetTimer(_hwnd, TIMER_ID, 50, IntPtr.Zero);
                App.Log("lyric: 原生分层窗口已创建 " + _winX + "," + _winY);
                return true;
            }
            catch (Exception ex)
            {
                App.Log("lyric: 创建窗口异常 " + ex.Message);
                return false;
            }
        }

        private static void RegisterWindowClass()
        {
            if (_wndProc != null) return;
            _wndProc = WindowProc;
            var wc = new WNDCLASS
            {
                lpfnWndProc = Marshal.GetFunctionPointerForDelegate(_wndProc),
                lpszClassName = WinClass,
                hCursor = IntPtr.Zero
            };
            var atom = RegisterClassW(ref wc);
            if (atom == 0)
                App.Log("lyric: RegisterClass 失败 " + Marshal.GetLastWin32Error());
        }

        public void Stop()
        {
            try
            {
                if (_hwnd != IntPtr.Zero)
                {
                    SavePosition();
                    try { KillTimer(_hwnd, TIMER_ID); } catch { }
                    DestroyWindow(_hwnd);
                    _hwnd = IntPtr.Zero;
                }
            }
            catch { }
        }

        public void Dispose() => Stop();

        /* ---------------- 窗口过程：拖动 / 右键关闭 / 不抢焦点 ---------------- */
        private static IntPtr WindowProc(IntPtr h, uint msg, IntPtr wp, IntPtr lp)
        {
            switch (msg)
            {
                case WM_MOUSEACTIVATE:
                    return (IntPtr)MA_NOACTIVATE;   // 点歌词不抢当前窗口焦点
                case WM_NCHITTEST:
                    return (IntPtr)(_locked ? HTTRANSPARENT : HTCLIENT);  // 锁定后鼠标穿透
                case WM_LBUTTONDOWN:
                    if (!_locked)
                    {
                        _dragging = true;
                        GetCursorPos(out _dragOrigin);
                    }
                    return IntPtr.Zero;
                case WM_MOUSEMOVE:
                {
                    // 鼠标进了歌词区域 → 显示浅黑底板（需要先登记 MOUSELEAVE 才能收到离开消息）
                    if (!_hover)
                    {
                        _hover = true;
                        var tme = new TRACKMOUSEEVENT
                        {
                            cbSize = Marshal.SizeOf<TRACKMOUSEEVENT>(),
                            dwFlags = TME_LEAVE,
                            hwndTrack = h
                        };
                        TrackMouseEvent(ref tme);
                        Render();
                    }
                    if (_dragging && !_locked)
                    {
                        GetCursorPos(out POINT now);
                        _winX += now.X - _dragOrigin.X;
                        _winY += now.Y - _dragOrigin.Y;
                        _dragOrigin = now;
                        // 分层窗口的显示位置由 UpdateLayeredWindow 的 ptDst 决定，
                        // 光 SetWindowPos 不会搬走已合成的内容，必须跟着重画一次
                        Render();
                    }
                    return IntPtr.Zero;
                }
                case WM_MOUSELEAVE:
                    // 鼠标离开 → 底板淡出，只剩文字浮在桌面上
                    if (_hover)
                    {
                        _hover = false;
                        Render();
                    }
                    return IntPtr.Zero;
                case WM_LBUTTONUP:
                    if (_dragging)
                    {
                        _dragging = false;
                        SavePosition();
                    }
                    return IntPtr.Zero;
                case WM_RBUTTONUP:
                    // 右键关闭：写标记，让主窗口把「词」按钮复位
                    try { File.WriteAllText(ClosedFlagPath, DateTime.Now.Ticks.ToString()); } catch { }
                    PostQuit();
                    return IntPtr.Zero;
                case WM_TIMER:
                    if (wp == (IntPtr)TIMER_ID && _dirty)
                    {
                        _dirty = false;
                        Render();
                    }
                    return IntPtr.Zero;
                case WM_DESTROY:
                    try { KillTimer(h, TIMER_ID); } catch { }
                    return IntPtr.Zero;
            }
            return DefWindowProcW(h, msg, wp, lp);
        }

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr DefWindowProcW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);

        private const int WM_TIMER = 0x0113;
        private const uint TIMER_ID = 0x10;
        private const int WM_MOUSELEAVE = 0x02A3;
        private const uint TME_LEAVE = 0x00000002;

        [StructLayout(LayoutKind.Sequential)]
        private struct TRACKMOUSEEVENT
        {
            public int cbSize;
            public uint dwFlags;
            public IntPtr hwndTrack;
            public uint dwHoverTime;
        }

        [DllImport("user32.dll")]
        private static extern bool TrackMouseEvent(ref TRACKMOUSEEVENT tme);

        [DllImport("user32.dll")]
        private static extern uint SetTimer(IntPtr h, uint id, uint ms, IntPtr proc);

        [DllImport("user32.dll")]
        private static extern bool KillTimer(IntPtr h, uint id);

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT2 { public int Left, Top, Right, Bottom; }

        [DllImport("user32.dll")]
        private static extern bool SystemParametersInfo(uint action, uint param, ref RECT2 rect, uint winIni);
        private const uint SPI_GETWORKAREA = 0x0030;

        /// <summary>主屏工作区（不含任务栏）。不引 WinForms，避免额外程序集依赖。</summary>
        private static RECT2 WorkArea()
        {
            var r = new RECT2();
            try
            {
                if (!SystemParametersInfo(SPI_GETWORKAREA, 0, ref r, 0))
                    r = new RECT2 { Left = 0, Top = 0, Right = 1920, Bottom = 1040 };
            }
            catch { r = new RECT2 { Left = 0, Top = 0, Right = 1920, Bottom = 1040 }; }
            if (r.Right <= r.Left || r.Bottom <= r.Top)
                r = new RECT2 { Left = 0, Top = 0, Right = 1920, Bottom = 1040 };
            return r;
        }

        /// <summary>右键关闭：销毁窗口，并复位主界面按钮。</summary>
        private static void PostQuit()
        {
            try
            {
                if (_hwnd != IntPtr.Zero)
                {
                    SavePosition();
                    DestroyWindow(_hwnd);
                    _hwnd = IntPtr.Zero;
                }
            }
            catch { }
        }

        /* ---------------- 位置记忆 ---------------- */
        private static void RestorePosition(int w, int h)
        {
            bool restored = false;
            try
            {
                if (File.Exists(PosFile))
                {
                    var parts = File.ReadAllText(PosFile).Trim().Split(',');
                    if (parts.Length == 2 && int.TryParse(parts[0], out int l) && int.TryParse(parts[1], out int t))
                    {
                        var scr = WorkArea();
                        if (l >= scr.Left - 200 && l <= scr.Right - 60 && t >= scr.Top - 100 && t <= scr.Bottom - 30)
                        {
                            _winX = l; _winY = t; restored = true;
                        }
                    }
                }
            }
            catch { }

            if (!restored)
            {
                var wa = WorkArea();
                _winX = wa.Left + (wa.Right - wa.Left - w) / 2;
                _winY = wa.Bottom - h - 90;
            }
            if (_hwnd != IntPtr.Zero)
                SetWindowPos(_hwnd, IntPtr.Zero, _winX, _winY, 0, 0, 0x0001 | 0x0004);
        }

        private static void SavePosition()
        {
            try
            {
                if (!Directory.Exists(AppDir)) Directory.CreateDirectory(AppDir);
                File.WriteAllText(PosFile, _winX + "," + _winY);
            }
            catch { }
        }

        private static void ApplyLockStyle()
        {
            try
            {
                if (_hwnd == IntPtr.Zero) return;
                int ex = GetWindowLong(_hwnd, GWL_EXSTYLE);
                ex |= WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_TOPMOST;
                if (_locked) ex |= WS_EX_TRANSPARENT;
                else ex &= ~WS_EX_TRANSPARENT;
                SetWindowLong(_hwnd, GWL_EXSTYLE, ex);
            }
            catch { }
        }

        /* ---------------- 对外接口 ---------------- */
        public void SetLines(string cur, string next, double progress)
        {
            _cur = cur ?? "";
            _next = next ?? "";
            _progress = Math.Max(0, Math.Min(1, progress));
            QueueRender();
        }

        public void ApplyStyle(double fontSize, double opacity, bool twoLines, bool locked,
            int textR = 255, int textG = 255, int textB = 255,
            int litR = 255, int litG = 193, int litB = 60)
        {
            _fontSize = Math.Max(14, Math.Min(56, fontSize));
            _opacity = Math.Max(0.3, Math.Min(1, opacity));
            _twoLines = twoLines;
            _locked = locked;
            _textR = Clamp255(textR); _textG = Clamp255(textG); _textB = Clamp255(textB);
            _litR = Clamp255(litR); _litG = Clamp255(litG); _litB = Clamp255(litB);
            ApplyLockStyle();
            QueueRender();
        }

        private static int Clamp255(int v) => v < 0 ? 0 : (v > 255 ? 255 : v);

        private static volatile bool _dirty;

        /// <summary>
        /// 立即重绘。
        /// 坑：之前用 SetTimer + WM_TIMER 延迟重绘，但主窗口是 WinUI3 + WebView2，
        /// 消息循环被宿主占着，WM_TIMER 经常不能及时派发，结果是"歌词状态变了但画面不动"
        /// （日志显示窗口创建成功、屏幕却什么都没有）。
        /// 这里的调用方是 WebView2 的 WebMessageReceived，本来就在 UI 线程，
        /// 直接同步绘制最可靠。高频进度更新用 _lastKey 去重，不会造成重复渲染。
        /// </summary>
        private void QueueRender()
        {
            _dirty = true;
            try { Render(); } catch (Exception ex) { App.Log("lyric: queueRender " + ex.Message); }
            _dirty = false;
        }

        /* ---------------- 绘制（纯 Win32 GDI → 分层窗口） ----------------
         * 不用 System.Drawing.Common：那是额外 NuGet 包（还要带一份 gdiplus 封装），
         * 和"零体积"目标冲突。这里直接用 GDI 的 TextOutW + SetTextColor，
         * 文字抗锯齿走 ClearType/GDI 默认渲染，效果足够。
         * 逐字高亮：先把整句用橙色画一遍，再用白色画一遍 —— 白色那遍用
         * SetClip 限制在"进度之后"的矩形里，于是左半橙、右半白。
         */
        private static string _lastKey = "";

        private const int FW_BOLD = 700;
        private const int FW_NORMAL = 400;
        private const uint DT_LEFT = 0x0000;
        private const uint DT_SINGLELINE = 0x0020;
        private const uint DT_NOCLIP = 0x0100;
        private const int TRANSPARENT_MODE = 1;
        private const int OPAQUE_MODE = 2;

        [DllImport("gdi32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateFontW(int h, int w, int esc, int orient, int weight,
            uint italic, uint underline, uint strike, uint charset, uint outPrec, uint clipPrec,
            uint quality, uint pitch, string face);

        [DllImport("gdi32.dll", CharSet = CharSet.Unicode)]
        private static extern bool TextOutW(IntPtr hdc, int x, int y, string s, int c);

        [DllImport("gdi32.dll", CharSet = CharSet.Unicode)]
        private static extern bool GetTextExtentPoint32W(IntPtr hdc, string s, int c, out SIZE sz);

        // 取"完整文本实际能画多宽"，比 GetTextExtentPoint32W 更贴近真实渲染
        [DllImport("gdi32.dll", CharSet = CharSet.Unicode)]
        private static extern bool GetTextExtentExPointW(IntPtr hdc, string s, int c, int maxW,
            IntPtr nFit, IntPtr dx, out SIZE sz);

        [DllImport("gdi32.dll")]
        private static extern uint SetTextColor(IntPtr hdc, uint color);

        [DllImport("gdi32.dll")]
        private static extern uint SetBkMode(IntPtr hdc, int mode);

        [DllImport("gdi32.dll")]
        private static extern IntPtr CreateSolidBrush(IntPtr color);

        [DllImport("gdi32.dll")]
        private static extern int SetBkColor(IntPtr hdc, uint color);

        [DllImport("gdi32.dll")]
        private static extern int IntersectClipRect(IntPtr hdc, int l, int t, int r, int b);

        [DllImport("gdi32.dll")]
        private static extern int SaveDC(IntPtr hdc);

        [DllImport("gdi32.dll")]
        private static extern int RestoreDC(IntPtr hdc, int saved);

        private static uint Rgb(int r, int g, int b) => (uint)((b << 16) | (g << 8) | r);


        private static IntPtr PickFont(int px, int weight, out IntPtr old)
        {
            var h = CreateFontW(-px, 0, 0, 0, weight, 0, 0, 0, 0x86 /* GB2312 */, 0, 0, 5 /* CLEARTYPE_NATURAL */, 0, "Microsoft YaHei UI");
            old = IntPtr.Zero;
            return h;
        }

        private static int TextWidth(IntPtr hdc, IntPtr font, string text)
        {
            if (string.IsNullOrEmpty(text)) return 0;
            var prev = SelectObject(hdc, font);
            GetTextExtentPoint32W(hdc, text, text.Length, out var sz);
            // 再用 ExPoint 复核一次，取较大值（不同字体下两者会有几像素差异）
            SIZE sz2;
            try { GetTextExtentExPointW(hdc, text, text.Length, 0, IntPtr.Zero, IntPtr.Zero, out sz2); }
            catch { sz2 = sz; }
            SelectObject(hdc, prev);
            int cx = Math.Max(sz.cx, sz2.cx);
            // +12：ClearType 渲染比 GDI 测量略宽，留余量避免末尾被切
            return cx + 12;
        }

        /// <summary>
        /// 在"文字已画完"的 DIB 上合成半透明圆角底板。
        ///
        /// 关键：必须在 GDI 画完文字之后调用，且**只补文字像素为空（alpha=0）的位置**。
        /// 之前的写法是在画字之前整块覆盖缓冲区，把 alpha 全写成 0.6，
        /// 结果 GDI 的 TextOutW 在错误底色上叠加，出现"灰色方块 + 两段文字重叠"。
        /// </summary>
        /// <summary>
        /// 后处理：把 GDI 画好的文字转成带 alpha 的图层，并按需铺底板。
        ///
        /// 关键事实：DIB 是 32 位 BGRA，但 GDI 的 TextOutW **只写 RGB、不写 alpha**（alpha 恒为 0）。
        /// 之前用 alpha 判断"是不是文字像素"，条件永远不成立，底板把文字一起盖灰，
        /// 才出现截图里那种灰方块。
        ///
        /// 正确做法：我们在**全黑背景**上画字，所以 GDI 写出的 RGB 恰好等于
        /// "文字颜色 × 覆盖度"，也就是已经做过预乘的 alpha 结果。
        /// 因此直接把亮度当 alpha、RGB 保持原样，就是合法的预乘图。
        ///
        /// 底板：只在鼠标悬停时铺（用户要求：不碰它时只有文字，悬停才出现浅黑底）。
        /// </summary>
        private static void FinishLayer(byte[] px, int w, int h, bool showPlate)
        {
            try
            {
                int count = w * h * 4;

                // 1) 反推 alpha：黑底上画的字，亮度即覆盖度；RGB 已经是预乘值，不再改动
                for (int i = 0; i < count; i += 4)
                {
                    int b = px[i + 0], g = px[i + 1], r = px[i + 2];
                    int lum = (r * 77 + g * 151 + b * 28) >> 8;
                    px[i + 3] = (byte)(lum > 255 ? 255 : lum);
                }

                // 2) 底板：只在鼠标悬停时出现
                if (!showPlate) return;

                int plateA = (int)Math.Round(150 * _opacity);
                if (plateA < 40) plateA = 40;
                if (plateA > 170) plateA = 170;

                const int margin = 2;
                int radius = Math.Min(14, Math.Max(4, Math.Min(w, h) / 3));
                int left = margin, top = margin, right = w - margin - 1, bottom = h - margin - 1;
                if (right <= left || bottom <= top) return;

                for (int y = top; y <= bottom; y++)
                {
                    for (int x = left; x <= right; x++)
                    {
                        // 圆角：只有落在四角方形区域内才判断圆形
                        int cx = -1, cy = -1;
                        if (x < left + radius) cx = left + radius;
                        else if (x > right - radius) cx = right - radius;
                        if (y < top + radius) cy = top + radius;
                        else if (y > bottom - radius) cy = bottom - radius;
                        if (cx >= 0 && cy >= 0)
                        {
                            int dx = x - cx, dy = y - cy;
                            if (dx * dx + dy * dy > radius * radius) continue;  // 圆角外留透明
                        }

                        int i = (y * w + x) * 4;
                        int srcA = px[i + 3];
                        if (srcA >= 235) continue;   // 文字实心处不再压暗

                        // 黑色底板 source-over 到已有内容上（预乘 alpha 公式）
                        int keep = 255 - plateA;
                        px[i + 0] = (byte)(px[i + 0] * keep / 255);
                        px[i + 1] = (byte)(px[i + 1] * keep / 255);
                        px[i + 2] = (byte)(px[i + 2] * keep / 255);
                        px[i + 3] = (byte)(plateA + srcA * keep / 255);
                    }
                }
            }
            catch { }
        }

        private static void Render()
        {
            var hwnd = _hwnd;
            if (hwnd == IntPtr.Zero) return;
            try
            {
                var cur = _cur ?? "";
                var next = _twoLines ? (_next ?? "") : "";
                int fs = (int)_fontSize;
                int fn = Math.Max(13, (int)(fs * 0.66));

                // 描边/底板会向外扩，内边距必须覆盖它，否则文字会被窗口边缘裁掉
                // （之前白底截图里歌词右半截被切，就是 padX 小于描边半径导致的）
                int strokePx = Math.Max(2, (int)Math.Round(fs * 0.055));
                int padX = 18 + strokePx, padY = 10 + strokePx;
                int line1H = (int)Math.Ceiling(fs * 1.6) + strokePx;
                int line2H = (int)Math.Ceiling(fn * 1.5);
                bool showNext = !string.IsNullOrEmpty(next);

                // 先用一个临时 DC 量文字宽度
                IntPtr screenDc0 = GetDC(IntPtr.Zero);
                IntPtr probeDc = CreateCompatibleDC(screenDc0);
                IntPtr fMain = PickFont(fs, FW_BOLD, out _);
                IntPtr fNext = PickFont(fn, FW_NORMAL, out _);
                int wCur = Math.Max(120, TextWidth(probeDc, fMain, cur));
                int wNext = TextWidth(probeDc, fNext, next);
                DeleteObject(fMain); DeleteObject(fNext);
                DeleteDC(probeDc); ReleaseDC(IntPtr.Zero, screenDc0);

                int w = Math.Max(wCur, wNext) + padX * 2 + strokePx * 2;
                int h = line1H + padY * 2 + (showNext ? line2H + 6 : 0);
                if (w < 60) w = 60;
                if (h < 30) h = 30;

                var key = cur + "|" + next + "|" + _progress.ToString("F3") + "|" + fs + "|" + _opacity.ToString("F2") + "|" + w + "x" + h
                    + "|" + _textR + "," + _textG + "," + _textB + "|" + _litR + "," + _litG + "," + _litB;
                if (key == _lastKey) return;
                _lastKey = key;

                IntPtr screenDc = GetDC(IntPtr.Zero);
                IntPtr memDc = CreateCompatibleDC(screenDc);
                var bmi = new BITMAPINFO
                {
                    h = new BITMAPINFOHEADER
                    {
                        biSize = (uint)Marshal.SizeOf<BITMAPINFOHEADER>(),
                        biWidth = w,
                        biHeight = -h,   // 负高度 = 自上而下
                        biPlanes = 1,
                        biBitCount = 32,
                        biCompression = 0
                    }
                };
                IntPtr bits;
                IntPtr dib = CreateDIBSection(memDc, ref bmi, 0, out bits, IntPtr.Zero, 0);
                IntPtr oldBmp = SelectObject(memDc, dib);

                // 清成全透明（premultiplied alpha：全 0 即透明）
                // 用 Marshal.Copy 而不是 unsafe 指针，避免给工程开 AllowUnsafeBlocks
                int totalBytes = w * h * 4;
                Marshal.Copy(new byte[totalBytes], 0, bits, totalBytes);

                SetBkMode(memDc, TRANSPARENT_MODE);
                SetBkColor(memDc, 0);
                int alpha = (int)Math.Round(255 * _opacity);

                IntPtr fMain2 = PickFont(fs, FW_BOLD, out _);
                IntPtr fNext2 = PickFont(fn, FW_NORMAL, out _);
                IntPtr prevFont = SelectObject(memDc, fMain2);

                // ── 反差处理：白底/白窗口上白字必须靠"描边 + 底板"才看得见 ──
                // 旧实现只画了 2px 的 8 向偏移，白字压在白色背景上几乎完全融掉。
                // 现在做三层保障：
                //   1) 半透明圆角底板（压暗背景）
                //   2) 粗描边：用文字自身轮廓向外偏移一圈"黑描边层"
                //   3) 正常的文字本体（进度色 + 歌词色）

                // 粗描边：以 1px 步长在半径内画满一圈，形成实心外描边。
                // 描边只画在"文字外侧"，所以进度色和歌词色两层都要各自描边，
                // 否则后画的那层会把先画那层的描边内侧盖掉、笔画边缘发黑。
                int strokeR = strokePx;
                uint outline = Rgb(0, 0, 0);
                void Stroke(int color)
                {
                    SetTextColor(memDc, (uint)color);
                    for (int oy = -strokeR; oy <= strokeR; oy++)
                        for (int ox = -strokeR; ox <= strokeR; ox++)
                        {
                            if (ox * ox + oy * oy > strokeR * strokeR) continue;
                            if (ox == 0 && oy == 0) continue;
                            TextOutW(memDc, padX + ox, padY + oy, cur, cur.Length);
                        }
                }

                // 进度色层（已唱部分）先描边再填色
                Stroke((int)outline);
                SetTextColor(memDc, Rgb(_litR, _litG, _litB));
                TextOutW(memDc, padX, padY, cur, cur.Length);

                // 白色覆盖"还未唱到"的部分：裁剪区从进度点开始到右边
                int litW = (int)Math.Round(wCur * _progress);
                if (litW < wCur)
                {
                    int saved = SaveDC(memDc);
                    IntersectClipRect(memDc, padX + litW, 0, w + 10, h + 10);
                    Stroke((int)outline);
                    SetTextColor(memDc, Rgb(_textR, _textG, _textB));
                    TextOutW(memDc, padX, padY, cur, cur.Length);
                    RestoreDC(memDc, saved);
                }

                // 下一句
                if (showNext)
                {
                    int nx = padX + (int)(fs * 0.9);
                    int ny = padY + line1H + 6;
                    SelectObject(memDc, fNext2);
                    int strokeN = Math.Max(1, (int)Math.Round(fn * 0.06));
                    SetTextColor(memDc, Rgb(0, 0, 0));
                    for (int oy = -strokeN; oy <= strokeN; oy++)
                        for (int ox = -strokeN; ox <= strokeN; ox++)
                        {
                            if (ox * ox + oy * oy > strokeN * strokeN) continue;
                            if (ox == 0 && oy == 0) continue;
                            TextOutW(memDc, nx + ox, ny + oy, next, next.Length);
                        }
                    SetTextColor(memDc, Rgb((int)(216), (int)(216), (int)(216)));
                    TextOutW(memDc, nx, ny, next, next.Length);
                }

                // 整体透明度：逐像素乘以 opacity（premultiplied）
                // 统一后处理：先合成底板，再整体乘透明度，最后一次性写回
                {
                    var px = new byte[totalBytes];
                    Marshal.Copy(bits, px, 0, totalBytes);
                    FinishLayer(px, w, h, _hover);
                    if (alpha < 255)
                    {
                        for (int i = 0; i < totalBytes; i += 4)
                        {
                            if (px[i + 3] == 0) continue;
                            px[i + 3] = (byte)(px[i + 3] * alpha / 255);
                            px[i + 0] = (byte)(px[i + 0] * alpha / 255);
                            px[i + 1] = (byte)(px[i + 1] * alpha / 255);
                            px[i + 2] = (byte)(px[i + 2] * alpha / 255);
                        }
                    }
                    Marshal.Copy(px, 0, bits, totalBytes);
                }

                SelectObject(memDc, prevFont);
                DeleteObject(fMain2); DeleteObject(fNext2);

                var size = new SIZE { cx = w, cy = h };
                var src = new POINT { X = 0, Y = 0 };
                var dst = new POINT { X = _winX, Y = _winY };
                var blend = new BLENDFUNCTION
                {
                    BlendOp = AC_SRC_OVER,
                    BlendFlags = 0,
                    SourceConstantAlpha = 255,
                    AlphaFormat = AC_SRC_ALPHA
                };
                bool ulwOk = UpdateLayeredWindow(hwnd, screenDc, ref dst, ref size, memDc, ref src, 0, ref blend, ULW_ALPHA);
                if (!ulwOk)
                    App.Log("lyric: UpdateLayeredWindow 失败 err=" + Marshal.GetLastWin32Error()
                        + " size=" + w + "x" + h + " pos=" + _winX + "," + _winY);

                SelectObject(memDc, oldBmp);
                DeleteObject(dib);
                DeleteDC(memDc);
                ReleaseDC(IntPtr.Zero, screenDc);
                _lastW = w; _lastH = h;
            }
            catch (Exception ex)
            {
                App.Log("lyric: 绘制失败 " + ex.Message);
            }
        }

        /* ---------------- 右键关闭标记（主窗口轮询） ---------------- */
        public static string ClosedFlagPath => Path.Combine(AppDir, "lyric_closed.flag");

        public static bool ConsumeClosedFlag()
        {
            try
            {
                var p = ClosedFlagPath;
                if (!File.Exists(p)) return false;
                File.Delete(p);
                return true;
            }
            catch { return false; }
        }

        public static void ClearClosedFlag()
        {
            try { if (File.Exists(ClosedFlagPath)) File.Delete(ClosedFlagPath); } catch { }
        }
    }
}
