# 橙汁音乐

一个 Windows 桌面音乐播放器，聚合 B站、网易云音乐、QQ音乐三个音源，支持搜索、歌单、每日推荐、桌面歌词。

## 技术栈

| 层 | 技术 |
|---|---|
| 外壳 | WinUI 3 / Windows App SDK（.NET 9） |
| 界面 | WebView2 嵌入本地 HTML/CSS/JS |
| 本地引擎 | Node.js 本地 HTTP 服务（三音源 API 聚合） |
| 桌面歌词 | 独立分层窗口（UpdateLayeredWindow + GDI） |

## 功能

- **三源聚合搜索**：B站、网易云、QQ音乐竖排三列并列展示，下滑加载更多
- **歌单搜索**：网易云 + QQ音乐双列并排，无限加载
- **每日推荐**：基于收藏与播放历史构建用户画像，按相似歌手 / 同风格召回，硬过滤已听过与已收藏的歌曲
- **桌面歌词**：逐字高亮，鼠标悬停才显示底板，其余时间完全透明
- **托盘常驻**：关闭时可选最小化到托盘或直接退出，可记忆选择
- **音量归一化**：Web Audio GainNode 统一各音源响度

## 目录结构

```
src/                    WinUI 3 外壳
  MainWindow.xaml.cs    主窗口、WebView2 宿主、窗口拖拽与消息桥
  EngineHost.cs         本地引擎进程管理
  LyricHost.cs          桌面歌词分层窗口
  TrayIcon.cs           托盘图标与右键菜单
engine/                 本地 Node 引擎
  server.js             HTTP 服务入口
  bili-core.js          B站音源
  netease-core.js       网易云音源（weapi 加解密）
  qq-core.js            QQ音乐音源
  update-core.js        版本检查与更新下载
  src/                  前端页面（HTML/CSS/JS）
LyricHost/              桌面歌词独立进程
build/                  图标生成、MSIX 打包、安装脚本
selftest.js             前端自动化测试
```

## 构建

需要 .NET 9 SDK、Node.js 20+。

```bash
./build.sh          # 编译外壳并组装输出目录
./release.sh        # 生成绿色版压缩包与 MSIX
```

运行前端自测：

```bash
node selftest.js
```

## 说明

- 本项目仅供个人学习与技术研究使用，音源内容版权归各平台所有。
- 请勿将本项目用于任何商业用途。
- 登录凭据保存在本地 `devdata/` 与 `engine/data/`，已在 `.gitignore` 中排除，不会进入仓库。

## 当前版本

见 `version.txt`。
