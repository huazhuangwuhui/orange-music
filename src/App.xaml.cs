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
                Log("已有实例在运行，退出本次启动");
                Exit();
                return;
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

        private static Mutex _mutex;
    }
}
