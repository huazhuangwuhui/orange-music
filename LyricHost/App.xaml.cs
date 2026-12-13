using System;
using System.IO;
using System.Threading;
using System.Windows;

namespace LyricHost;

public partial class App : Application
{
    private static Mutex _single;

    protected override void OnStartup(StartupEventArgs e)
    {
        // 先写一条启动日志：LyricHost 若闪退，从这里能看出是流程问题还是崩溃
        Log("OnStartup 进入");

        // 单实例：已有歌词窗口在跑就不再开第二个
        _single = new Mutex(true, "Global\\CZ_LyricHost_Single", out bool isNew);
        if (!isNew)
        {
            Log("单实例已存在，退出");
            Shutdown();
            return;
        }

        // 不要因窗口关闭以外的原因自动退出
        ShutdownMode = ShutdownMode.OnMainWindowClose;

        try
        {
            var win = new MainWindow();
            MainWindow = win;
            win.Show();
            Log("窗口已显示");
        }
        catch (Exception ex)
        {
            Log("创建窗口失败: " + ex);
            Shutdown();
            return;
        }

        base.OnStartup(e);
    }

    /// <summary>写到主程序同一个日志目录，便于统一排查。</summary>
    public static void Log(string msg)
    {
        try
        {
            var dir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "OrangeJuiceMusic");
            Directory.CreateDirectory(dir);
            var path = Path.Combine(dir, "startup.log");
            var line = DateTime.Now.ToString("HH:mm:ss.fff") + "  [lyrichost] " + msg + "\r\n";
            File.AppendAllText(path, line, System.Text.Encoding.UTF8);
        }
        catch { }
    }
}
