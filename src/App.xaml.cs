using System;
using System.IO;
using System.Text;
using System.Threading;
using Microsoft.UI.Xaml;

namespace OrangeJuiceMusic
{
    public partial class App : Application
    {
        private Window _window;
        public static readonly string LogPath = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "OrangeJuiceMusic", "startup.log");

        public static void Log(string msg)
        {
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(LogPath));
                File.AppendAllText(LogPath, DateTime.Now.ToString("HH:mm:ss.fff") + "  " + msg + Environment.NewLine, Encoding.UTF8);
            }
            catch { }
        }

        public App()
        {
            Log("---- App ctor begin ----");
            // 整体固定深色：标题栏 / Mica / 系统按钮与播放器界面保持一致，避免顶部出现白边
            RequestedTheme = ApplicationTheme.Dark;
            AppDomain.CurrentDomain.UnhandledException += (s, e) =>
            {
                Log("UNHANDLED: " + (e.ExceptionObject as Exception)?.ToString());
            };
            this.UnhandledException += (s, e) =>
            {
                Log("XAML UNHANDLED: " + e.Message + "\n" + e.Exception);
                e.Handled = true;
            };
            try
            {
                InitializeComponent();
                Log("InitializeComponent done");
            }
            catch (Exception ex)
            {
                Log("InitializeComponent FAILED: " + ex);
                throw;
            }
        }

        protected override void OnLaunched(LaunchActivatedEventArgs args)
        {
            Log("OnLaunched begin");
            bool created;
            _mutex = new Mutex(true, "OrangeJuiceMusic.SingleInstance.v1", out created);
            if (!created)
            {
                /* 已有实例在运行。以前这里直接 Exit()，用户点快捷方式毫无反应；
                 * 如果已有实例的窗口是"隐藏到托盘"的状态（SW_HIDE + MainWindowHandle=0），
                 * 用户就彻底没法把它叫出来了（实测就是这种情况）。
                 * 现在：先试着唤醒已有实例的窗口；唤醒了就正常退出本次启动，
                 * 唤不醒（进程卡死/窗口不存在）就把互斥量抢回来自己起。 */
                Log("已有实例在运行，尝试唤醒已有窗口");
                if (TryWakeExisting())
                {
                    Log("已唤醒已有实例，退出本次启动");
                    Exit();
                    return;
                }
                Log("唤醒已有实例失败，释放互斥量后重新启动");
                try { _mutex.Dispose(); } catch { }
                bool created2;
                _mutex = new Mutex(true, "OrangeJuiceMusic.SingleInstance.v1", out created2);
                if (!created2)
                {
                    Log("仍无法取得互斥量，退出本次启动");
                    Exit();
                    return;
                }
            }
            try
            {
                _window = new MainWindow();
                Log("MainWindow created");
                _window.Activate();
                Log("Activate done");
            }
            catch (Exception ex)
            {
                Log("OnLaunched FAILED: " + ex);
                throw;
            }
        }

        /// <summary>
        /// 让已在运行的实例把窗口显示出来（从托盘恢复）。
        /// 用一个本地临时文件当"信号"：已有实例的窗口里有个定时器（见 MainWindow.WatchWakeSignal），
        /// 每分钟检查这个文件的修改时间，发现变了就 ShowFromTray。
        /// 这样不需要跨进程消息或命名管道，也不依赖对方是否响应。
        /// 返回 true 表示已有实例存活且已被唤醒。
        /// </summary>
        private static bool TryWakeExisting()
        {
            try
            {
                var p = WakeSignalPath;
                // 已有实例如果真活着，它的引擎进程还在：用 --version 那个端口探测太绕，
                // 这里直接看进程是否在跑（按进程名）更直接。
                var procs = System.Diagnostics.Process.GetProcessesByName("OrangeJuiceMusic");
                var alive = false;
                foreach (var pr in procs)
                {
                    try
                    {
                        if (pr.Id != Environment.ProcessId) { alive = true; break; }
                    }
                    catch { }
                    finally { try { pr.Dispose(); } catch { } }
                }
                if (!alive) return false;

                // 写一个信号文件，已有实例的定时器会看到它
                Directory.CreateDirectory(Path.GetDirectoryName(p)!);
                File.WriteAllText(p, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString());
                return true;
            }
            catch (Exception ex)
            {
                Log("TryWakeExisting: " + ex.Message);
                return false;
            }
        }

        public static string WakeSignalPath => Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "OrangeJuiceMusic", "wake.signal");

        /// <summary>
        /// 退出时释放单实例互斥量。
        /// 之前只在进程结束（AppDomain 卸载）时才由系统回收，
        /// 如果窗口隐藏到托盘后进程没真正退出，后续任何一次启动都会被这句
        /// 「已有实例在运行」挡回来——用户反馈的"经常启动不了"就是这个（实测进程还活着、
        /// 窗口 MainWindowHandle=0，但点快捷方式毫无反应）。这里显式 Release，
        /// 保证窗口真正关掉之后互斥量立刻可用。
        /// </summary>
        public static void ReleaseSingleInstance()
        {
            try
            {
                if (_mutex != null)
                {
                    _mutex.ReleaseMutex();
                    _mutex.Dispose();
                    _mutex = null;
                }
            }
            catch { }
            finally
            {
                try { _mutex?.Dispose(); _mutex = null; } catch { }
            }
        }

        private static Mutex _mutex;
    }
}
