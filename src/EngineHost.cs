using System;
using System.IO;
using System.Threading.Tasks;
using OrangeJuiceMusic.Engine;
using OrangeJuiceMusic.Engine.Sources;

namespace OrangeJuiceMusic
{
    /// <summary>
    /// 本地播放引擎的宿主。
    ///
    /// 现在是进程内实现：引擎就是本程序自己，不再拉起 bundled node.exe。
    /// 这样省掉整个 Node 运行时与依赖树（安装包与磁盘占用各少一大截），
    /// 也不再需要子进程握手、标准输出读端口、崩溃后重启那一套。
    ///
    /// 对外行为不变：仍然监听 127.0.0.1 的随机端口，界面通过 WebView2 访问 BaseUrl。
    /// </summary>
    internal sealed class EngineHost : IDisposable
    {
        private CzEngine _engine;

        public string BaseUrl => _engine?.BaseUrl ?? "";

        public bool IsRunning => _engine != null;

        /// <summary>用户数据目录：%LOCALAPPDATA%\OrangeJuiceMusic\data</summary>
        public static string DataDir => Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "OrangeJuiceMusic", "data");

        public static string EngineDir => Path.Combine(AppContext.BaseDirectory, "engine");

        public Task<bool> StartAsync(int timeoutMs = 30000)
        {
            try
            {
                Directory.CreateDirectory(DataDir);

                // 必须在构造音源之前设：cookie 罐、歌词缓存、library.json 都按它定位。
                // 值与旧 Node 宿主传的 CZ_DATA 完全一致，用户升级后登录态原地可用。
                Environment.SetEnvironmentVariable("CZ_DATA", DataDir);

                SeedData();
                ClearCachesOnVersionChange();

                _engine = new CzEngine(0);

                // 注册顺序不急，各路自己认领路径；这里按「主源 → 云端 → 兜底库」排
                var video = new SourceB(_engine);
                var cloud = new SourceA(_engine);
                var licensed = new SourceC(_engine);
                _engine.Register(video);
                _engine.Register(cloud);
                _engine.Register(licensed);

                // 本地曲库 / 推荐（免登录）：推荐、歌单、歌手不再依赖平台登录态
                var catalog = new CatalogService(() => _engine?.BaseUrl);
                _engine.Register(catalog);
                catalog.EnsureSync();

                // 曲目元数据索引：内置索引秒搜 + 未命中实时兜底 + 自动沉淀
                _engine.Register(new TrackIndexService(() => _engine?.BaseUrl));

                // 下载管理要能向云端/正版库取原始地址，所以放在它们之后构造
                _engine.Register(new DownloadManager(cloud, licensed));
                _engine.Register(new UpdateManager());

                // 歌词兜底链：正版曲库优先（翻唱/无版权曲目常只有那边有词），再回云端
                LyricProviders.Register(licensed);
                LyricProviders.Register(cloud);

                _engine.Start();
                App.Log("engine: 进程内引擎已启动 " + _engine.BaseUrl + " (port " + _engine.Port + ")");
                return Task.FromResult(true);
            }
            catch (Exception ex)
            {
                App.Log("engine: 启动失败 " + ex);
                try { _engine?.Dispose(); } catch { }
                _engine = null;
                return Task.FromResult(false);
            }
        }

        /// <summary>首次运行时把随包的初始数据（登录凭证/歌单/设置）铺到用户目录</summary>
        private static void SeedData()
        {
            try
            {
                var seed = Path.Combine(EngineDir, "seed");
                if (!Directory.Exists(seed)) return;
                foreach (var f in Directory.GetFiles(seed))
                {
                    var name = Path.GetFileName(f);
                    var target = Path.Combine(DataDir, name);
                    // 内置索引是随包只读数据，升级后需要覆盖为新版；用户数据文件只首次铺设
                    if (name == "index-tracks.txt") File.Copy(f, target, true);
                    else if (!File.Exists(target)) File.Copy(f, target, false);
                }
            }
            catch (Exception ex) { App.Log("seed 失败 " + ex.Message); }
        }

        /// <summary>
        /// 版本变了就清缓存（用户要求：每次更新都自动清，别再吃旧版本/旧数据的亏）。
        /// 只清「可再生的缓存」：图片/歌词缓存、下载缓存、Edge 登录用的临时 profile；
        /// 用户数据（登录 cookie、library.json、catalog.json、下载成品）一律不动。
        /// 用一个小文件记住上次启动的版本号，升级后第一次启动发现不一致才清，平时不白清。
        /// </summary>
        private static void ClearCachesOnVersionChange()
        {
            try
            {
                var verFile = Path.Combine(DataDir, "last-version.txt");
                var cur = ReadCurrentVersion();
                var last = File.Exists(verFile) ? File.ReadAllText(verFile).Trim() : "";
                if (cur.Length == 0 || cur == last) return;

                ClearCacheDirs();
                File.WriteAllText(verFile, cur);
                App.Log("cache: 版本变化 " + (last.Length == 0 ? "(首次)" : last) + " → " + cur + "，已清缓存");
            }
            catch (Exception ex) { App.Log("清缓存失败 " + ex.Message); }
        }

        private static string ReadCurrentVersion()
        {
            try
            {
                var f = Path.Combine(EngineDir, "version.txt");
                if (File.Exists(f)) return File.ReadAllText(f).Trim();
            }
            catch { }
            try
            {
                var f = Path.Combine(AppContext.BaseDirectory, "version.txt");
                if (File.Exists(f)) return File.ReadAllText(f).Trim();
            }
            catch { }
            return "";
        }

        /// <summary>清可再生的缓存目录（不删用户数据）。</summary>
        public static void ClearCacheDirs()
        {
            try
            {
                var cache = Path.Combine(DataDir, "cache");
                if (Directory.Exists(cache)) Directory.Delete(cache, true);
            }
            catch (Exception ex) { App.Log("清 cache 失败 " + ex.Message); }
            try
            {
                var edge = Path.Combine(DataDir, "edge-profile");
                if (Directory.Exists(edge)) Directory.Delete(edge, true);
            }
            catch (Exception ex) { App.Log("清 edge-profile 失败 " + ex.Message); }
        }

        public void Dispose()
        {
            var e = _engine;
            _engine = null;
            if (e == null) return;
            try { e.Dispose(); } catch { }
        }
    }
}
