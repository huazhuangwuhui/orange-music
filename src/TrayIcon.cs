using System;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.UI.Xaml;

namespace OrangeJuiceMusic
{
    /// <summary>
    /// 系统托盘图标（零依赖，纯 Win32 Shell_NotifyIcon）。
    ///
    /// 为什么要它：用户希望"关闭时可以选择最小化到托盘继续播放"，
    /// WinUI 3 自带没有 NotifyIcon，引第三方库又要多带一份依赖，
    /// 直接用 Shell_NotifyIcon 最省（安装包不增大）。
    ///
    /// 交互：
    ///   · 左键单击 / 双击 → 还原主窗口
    ///   · 右键 → 弹出菜单（显示主界面 / 退出）
    /// </summary>
    internal sealed class TrayIcon : IDisposable
    {
        private const int NIM_ADD = 0x00000000;
        private const int NIM_MODIFY = 0x00000001;
        private const int NIM_DELETE = 0x00000002;
        private const int NIF_MESSAGE = 0x00000001;
        private const int NIF_ICON = 0x00000002;
        private const int NIF_TIP = 0x00000004;
        private const int WM_APP = 0x8000;
        private const int WM_TRAY = WM_APP + 0x20;
        private const int WM_LBUTTONUP = 0x0202;
        private const int WM_LBUTTONDBLCLK = 0x0203;
        private const int WM_RBUTTONUP = 0x0205;
        private const int MF_STRING = 0x00000000;
        private const int MF_SEPARATOR = 0x00000800;
        private const int MF_CHECKED = 0x00000008;
        private const int TPM_RIGHTBUTTON = 0x0002;
        private const int TPM_RETURNCMD = 0x0100;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct NOTIFYICONDATA
        {
            public int cbSize;
            public IntPtr hWnd;
            public int uID;
            public int uFlags;
            public int uCallbackMessage;
            public IntPtr hIcon;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
            public string szTip;
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern bool Shell_NotifyIconW(int msg, ref NOTIFYICONDATA data);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern uint RegisterWindowMessageW(string name);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr LoadImageW(IntPtr inst, string name, uint type, int cx, int cy, uint load);

        // 从 exe/dll 里抽第 n 个图标资源（n=0 表示第一个）
        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr ExtractIconW(IntPtr inst, string exeFile, int iconIndex);

        [DllImport("user32.dll")]
        private static extern bool DestroyIcon(IntPtr icon);

        [DllImport("user32.dll")]
        private static extern IntPtr CreatePopupMenu();

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern bool AppendMenuW(IntPtr menu, int flags, IntPtr id, string text);

        [DllImport("user32.dll")]
        private static extern int TrackPopupMenuEx(IntPtr menu, int flags, int x, int y, IntPtr hwnd, IntPtr param);

        [DllImport("user32.dll")]
        private static extern bool DestroyMenu(IntPtr menu);

        [DllImport("user32.dll")]
        private static extern bool GetCursorPos(out POINT p);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hwnd);

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT { public int X, Y; }

        private const uint IMAGE_ICON = 1;
        private const uint LR_LOADFROMFILE = 0x00000010;
        private const uint LR_DEFAULTSIZE = 0x00000040;

        /// <summary>系统广播的消息号：资源管理器启动时发（含重启）。0 = 未取到。</summary>
        private static readonly int _taskbarCreatedMsg =
            (int)RegisterWindowMessageW("TaskbarCreated");

        private NOTIFYICONDATA _data;
        private IntPtr _hIcon = IntPtr.Zero;
        private bool _added;
        private readonly IntPtr _hwnd;
        private readonly Action _onShow;
        private readonly Action _onExit;
        private readonly Action<string> _onCommand;   // 播放控制 / 桌面歌词 / 设置
        private SubclassProc _hook;

        private delegate IntPtr SubclassProc(IntPtr h, IntPtr msg, IntPtr wp, IntPtr lp);

        /// <summary>托盘图标是否已显示。</summary>
        public bool IsAdded => _added;

        public TrayIcon(IntPtr hwnd, Action onShow, Action onExit, Action<string> onCommand = null)
        {
            _hwnd = hwnd;
            _onShow = onShow;
            _onExit = onExit;
            _onCommand = onCommand;
        }

        /// <summary>菜单里"显示桌面歌词"的勾选态，由主窗口同步进来。</summary>
        public bool LyricChecked { get; set; }

        /// <summary>显示托盘图标。iconPath 传 exe 自身或 ico 文件；失败也不影响主功能。</summary>
        public bool Show(string iconPath, string tip)
        {
            try
            {
                if (_hIcon == IntPtr.Zero)
                {
                    // 路线一（首选）：直接取 exe 自己的图标资源。
                    // exe 编译时已用 AppIcon.ico 作为 ApplicationIcon，资源一定存在，
                    // 不依赖文件是否被打进包、也不受 ico 尺寸影响。
                    try
                    {
                        var exe = Environment.ProcessPath;
                        if (!string.IsNullOrEmpty(exe))
                        {
                            _hIcon = ExtractIconW(IntPtr.Zero, exe, 0);
                            if (_hIcon != IntPtr.Zero && _hIcon != (IntPtr)(-1))
                                App.Log("tray: 图标取自 exe 资源");
                            else
                                _hIcon = IntPtr.Zero;
                        }
                    }
                    catch { }

                    // 路线二：按 ico 文件多尺寸加载
                    if (_hIcon == IntPtr.Zero)
                    {
                        if (!string.IsNullOrEmpty(iconPath) && System.IO.File.Exists(iconPath))
                            _hIcon = LoadImageW(IntPtr.Zero, iconPath, IMAGE_ICON, 16, 16, LR_LOADFROMFILE);
                    }

                    // 路线三：常见位置 + 多尺寸兜底（并会写日志，便于诊断）
                    if (_hIcon == IntPtr.Zero)
                        _hIcon = LoadIconFlexible(iconPath);

                    if (_hIcon == IntPtr.Zero)
                        App.Log("tray: 三条路线都没拿到图标，托盘会显示空白");
                }

                _data = new NOTIFYICONDATA
                {
                    cbSize = Marshal.SizeOf<NOTIFYICONDATA>(),
                    hWnd = _hwnd,
                    uID = 1,
                    uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP,
                    uCallbackMessage = WM_TRAY,
                    hIcon = _hIcon,
                    szTip = tip ?? "橙汁音乐"
                };
                if (!Shell_NotifyIconW(NIM_ADD, ref _data))
                {
                    App.Log("tray: NIM_ADD 失败");
                    return false;
                }
                _added = true;
                InstallHook();
                App.Log("tray: 托盘图标已显示");
                return true;
            }
            catch (Exception ex)
            {
                App.Log("tray: show 异常 " + ex.Message);
                return false;
            }
        }

        /// <summary>
        /// 在常见位置找 ico 并多尺寸重试加载。
        /// Windows 托盘实际按 DPI 取 16/20/24/32，ico 里没有对应尺寸时会返回 NULL，
        /// 这里逐个尺寸试，配合 LR_DEFAULTSIZE 兜住。
        /// </summary>
        private static IntPtr LoadIconFlexible(string hintPath)
        {
            try
            {
                var baseDir = AppContext.BaseDirectory;
                var cands = new System.Collections.Generic.List<string>();
                if (!string.IsNullOrEmpty(hintPath)) cands.Add(hintPath);
                cands.Add(System.IO.Path.Combine(baseDir, "Assets", "AppIcon.ico"));
                cands.Add(System.IO.Path.Combine(baseDir, "AppIcon.ico"));

                int[] sizes = { 16, 20, 24, 32, 48, 0 };   // 0 = LR_DEFAULTSIZE
                foreach (var f in cands)
                {
                    if (string.IsNullOrEmpty(f) || !System.IO.File.Exists(f)) continue;
                    foreach (var sz in sizes)
                    {
                        var h = LoadImageW(IntPtr.Zero, f, IMAGE_ICON, sz, sz,
                            LR_LOADFROMFILE | (sz == 0 ? LR_DEFAULTSIZE : 0));
                        if (h != IntPtr.Zero)
                        {
                            App.Log("tray: 图标加载成功 " + f + " size=" + (sz == 0 ? "default" : sz.ToString()));
                            return h;
                        }
                    }
                    App.Log("tray: 图标加载失败 " + f + " err=" + Marshal.GetLastWin32Error());
                }
            }
            catch (Exception ex) { App.Log("tray: LoadIconFlexible " + ex.Message); }
            return IntPtr.Zero;
        }

        /// <summary>挂消息钩子接托盘回调（子类化主窗口，不影响原有逻辑）。</summary>
        private void InstallHook()
        {
            if (_hook != null) return;
            _hook = HookProc;
            SetWindowSubclass(_hwnd, _hook, 1, IntPtr.Zero);
        }

        [DllImport("comctl32.dll")]
        private static extern bool SetWindowSubclass(IntPtr hwnd, SubclassProc proc, IntPtr id, IntPtr data);

        [DllImport("comctl32.dll")]
        private static extern bool RemoveWindowSubclass(IntPtr hwnd, SubclassProc proc, IntPtr id);

        private IntPtr HookProc(IntPtr h, IntPtr msg, IntPtr wp, IntPtr lp)
        {
            /* 资源管理器（explorer.exe）重启后会广播 TaskbarCreated。
             * 不处理的话托盘图标就消失了：窗口还藏在托盘里（SW_HIDE），
             * 用户看不到也点不到 → 只能去任务管理器结束进程 → 用户感觉"启动不了"。
             * 这里收到广播就重新 NIM_ADD，让图标自己回来。 */
            if (_taskbarCreatedMsg != 0 && (int)msg == _taskbarCreatedMsg)
            {
                try
                {
                    if (_added) { Shell_NotifyIconW(NIM_DELETE, ref _data); _added = false; }
                    if (Shell_NotifyIconW(NIM_ADD, ref _data)) { _added = true; App.Log("tray: explorer 重启后已重新挂上托盘图标"); }
                }
                catch (Exception ex) { App.Log("tray: 重新挂图标失败 " + ex.Message); }
                return IntPtr.Zero;
            }

            if ((int)msg == WM_TRAY)
            {
                int evt = (int)(lp.ToInt64() & 0xFFFF);
                if (evt == WM_LBUTTONUP || evt == WM_LBUTTONDBLCLK)
                {
                    try { _onShow?.Invoke(); } catch { }
                    return IntPtr.Zero;
                }
                if (evt == WM_RBUTTONUP)
                {
                    ShowMenu();
                    return IntPtr.Zero;
                }
            }
            return DefSubclassProc(h, msg, wp, lp);
        }

        [DllImport("comctl32.dll")]
        private static extern IntPtr DefSubclassProc(IntPtr h, IntPtr msg, IntPtr wp, IntPtr lp);

        // 菜单项 id
        private const int ID_SHOW = 1;
        private const int ID_PLAY_PAUSE = 10;
        private const int ID_PREV = 11;
        private const int ID_NEXT = 12;
        private const int ID_LYRIC = 20;
        private const int ID_SETTINGS = 30;
        private const int ID_EXIT = 90;

        /// <summary>
        /// 托盘右键菜单，结构参照 QQ 音乐：
        ///   [播放/上一首/下一首]
        ///   [显示桌面歌词（可勾选）]
        ///   [设置]
        ///   [退出]
        /// Win32 弹菜单本身没有图标，用分隔线分组已能还原那种层级感。
        /// </summary>
        private void ShowMenu()
        {
            try
            {
                GetCursorPos(out POINT p);
                var menu = CreatePopupMenu();

                AppendMenuW(menu, MF_STRING, (IntPtr)ID_PLAY_PAUSE, "播放 / 暂停");
                AppendMenuW(menu, MF_STRING, (IntPtr)ID_PREV, "上一首");
                AppendMenuW(menu, MF_STRING, (IntPtr)ID_NEXT, "下一首");
                AppendMenuW(menu, MF_SEPARATOR, IntPtr.Zero, null);

                AppendMenuW(menu, MF_STRING | (LyricChecked ? MF_CHECKED : 0), (IntPtr)ID_LYRIC, "显示桌面歌词");
                AppendMenuW(menu, MF_SEPARATOR, IntPtr.Zero, null);

                AppendMenuW(menu, MF_STRING, (IntPtr)ID_SHOW, "打开主界面");
                AppendMenuW(menu, MF_STRING, (IntPtr)ID_SETTINGS, "设置");
                AppendMenuW(menu, MF_SEPARATOR, IntPtr.Zero, null);

                AppendMenuW(menu, MF_STRING, (IntPtr)ID_EXIT, "退出橙汁音乐");

                SetForegroundWindow(_hwnd);
                int cmd = TrackPopupMenuEx(menu, TPM_RIGHTBUTTON | TPM_RETURNCMD, p.X, p.Y, _hwnd, IntPtr.Zero);
                DestroyMenu(menu);

                switch (cmd)
                {
                    case ID_SHOW: _onShow?.Invoke(); break;
                    case ID_PLAY_PAUSE: _onCommand?.Invoke("playpause"); break;
                    case ID_PREV: _onCommand?.Invoke("prev"); break;
                    case ID_NEXT: _onCommand?.Invoke("next"); break;
                    case ID_LYRIC: _onCommand?.Invoke("toggledl"); break;
                    case ID_SETTINGS: _onCommand?.Invoke("settings"); break;
                    case ID_EXIT: _onExit?.Invoke(); break;
                }
            }
            catch (Exception ex) { App.Log("tray: menu " + ex.Message); }
        }

        public void Dispose()
        {
            try
            {
                if (_added)
                {
                    Shell_NotifyIconW(NIM_DELETE, ref _data);
                    _added = false;
                }
                if (_hook != null)
                {
                    try { RemoveWindowSubclass(_hwnd, _hook, 1); } catch { }
                    _hook = null;
                }
                if (_hIcon != IntPtr.Zero) { DestroyIcon(_hIcon); _hIcon = IntPtr.Zero; }
            }
            catch { }
        }
    }
}
