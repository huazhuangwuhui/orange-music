using System;
using System.IO;
using System.Threading;
using OrangeJuiceMusic.Engine;
using OrangeJuiceMusic.Engine.Sources;

namespace OrangeJuiceMusic.Engine
{
    /// <summary>
    /// 只跑引擎、不开界面的调试宿主。
    ///
    /// 用途：调前端布局时不必反复打包 WinUI/APK —— 起一个本地引擎，
    ///       用浏览器（含 Playwright 手机视口）直接访问它输出的地址即可。
    ///
    /// 用法：engine-serve "用户数据目录" "前端目录" [端口]
    /// </summary>
    internal static class Program
    {
        private static int Main(string[] args)
        {
            if (args.Length < 2)
            {
                Console.WriteLine("用法: engine-serve <数据目录> <前端目录> [端口]");
                return 2;
            }

            var dataDir = Path.GetFullPath(args[0]);
            var webRoot = Path.GetFullPath(args[1]);
            int port = args.Length > 2 ? int.Parse(args[2]) : 0;

            Directory.CreateDirectory(dataDir);
            Environment.SetEnvironmentVariable("CZ_DATA", dataDir);
            Environment.SetEnvironmentVariable("CZ_WEB_ROOT", webRoot);

            using var engine = new CzEngine(port);
            var video = new SourceB(engine);
            var cloud = new SourceA(engine);
            var licensed = new SourceC(engine);
            engine.Register(video);
            engine.Register(cloud);
            engine.Register(licensed);
            var catalog = new CatalogService(() => engine.BaseUrl);
            engine.Register(catalog);
            if (Environment.GetEnvironmentVariable("CZ_CATALOG_AUTOSYNC") != "0") catalog.EnsureSync();
            engine.Register(new TrackIndexService(() => engine.BaseUrl));
            engine.Register(new DownloadManager(cloud, licensed));
            // 正式宿主 EngineHost 注册了 UpdateManager，这里原本漏了 ——
            // 不注册的话 /api/update/* 全部 404，调更新功能没法在调试宿主上测。
            engine.Register(new UpdateManager());
            LyricProviders.Register(licensed);
            LyricProviders.Register(cloud);
            engine.Start();

            // 前端脚本按这行解析端口；改这行格式要同步改调用方
            Console.WriteLine("BASE_URL " + engine.BaseUrl);
            Console.Out.Flush();

            // 一直挂着，直到被外部结束
            var quit = new ManualResetEventSlim(false);
            Console.CancelKeyPress += (_, e) => { e.Cancel = true; quit.Set(); };
            quit.Wait();
            return 0;
        }
    }
}
