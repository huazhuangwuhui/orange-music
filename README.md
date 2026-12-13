# 橙汁音乐

一个 Windows 桌面音乐播放器，聚合多个公开音源，支持搜索、歌单、每日推荐、桌面歌词。

> 本项目不提供、不分发任何音源内容，仅作为本地播放器与技术研究之用。

## 技术栈

| 层 | 技术 |
|---|---|
| 外壳 | WinUI 3 / Windows App SDK（.NET 9） |
| 界面 | WebView2 嵌入本地 HTML/CSS/JS |
| 本地引擎 | 进程内 C# HTTP 服务（多源接口聚合，自己实现 HTTP/1.1 与签名算法） |
| 桌面歌词 | 独立分层窗口（UpdateLayeredWindow + GDI） |

## 功能

- **多源聚合搜索**：多个音源结果竖排并列展示，下滑加载更多
- **歌单搜索**：双列并排，无限加载
- **每日推荐**：基于收藏与播放历史构建用户画像，按相似歌手 / 同风格召回，并过滤掉已听过与已收藏的歌曲
- **桌面歌词**：逐字高亮，鼠标悬停才显示底板，其余时间完全透明
- **托盘常驻**：关闭时可选最小化到托盘或直接退出，可记忆选择
- **音量归一化**：通过 Web Audio 统一各音源响度
- **自动更新**：读取 GitHub Releases 检查新版本并下载安装包
- **边下边听**：下载管理支持进度跟踪与本地文件流式回放（Range）

## 目录结构

```
src/                    WinUI 3 外壳
  MainWindow.xaml.cs    主窗口、WebView2 宿主、窗口拖拽与消息桥
  EngineHost.cs         本地引擎宿主（进程内启动，不再拉起子进程）
  Engine/               C# 引擎：HTTP 基座、媒体代理、签名算法、各音源实现
  LyricHost.cs          桌面歌词分层窗口
  TrayIcon.cs           托盘图标与右键菜单
engine/src/             前端页面（HTML/CSS/JS）
LyricHost/              桌面歌词独立进程
build/                  图标生成、MSIX 打包、安装脚本
tools/                  开发期验证程序（引擎自检、加密与二维码比对）
```

## 构建

需要 .NET 9 SDK。

```bash
./build.sh          # 编译外壳并组装输出目录
./release.sh        # 生成 MSIX 安装包（只出安装版）
```

打包前会先跑引擎自检（含真实网络全链路）：

```bash
dotnet run --project tools/engine-check/engine-check.csproj -c Release
```

## 下载

安装包见 [Releases](https://github.com/huazhuangwuhui/orange-music/releases)。

- **MSIX**：需先把 `OrangeJuiceMusic.cer` 导入「受信任的根证书颁发机构」，再安装（运行 `安装-橙汁音乐.bat` 会自动完成这两步）
- 不再提供绿色版（免安装包），只发安装版

## 声明

- 本项目仅供个人学习与技术研究使用，禁止用于任何商业用途。
- 本项目不提供、不分发任何音源内容；所有内容的版权归其各自权利人所有。
- 使用者应自行遵守所在地区法律法规及各平台服务条款。
- 登录凭据保存在本地 `devdata/` 与 `engine/data/`，已在 `.gitignore` 中排除，不会进入仓库。

## 当前版本

见 `version.txt`。
