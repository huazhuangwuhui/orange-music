# 橙汁音乐 · PC 端开发报告

> 用途：交接给另一会话窗口作为开发参考。
> 范围：**仅 Windows 桌面端**。手机/安卓相关内容不在本报告范围内，也不要基于本报告去改动手机工程。
> 版本基线：`1.12.0.3`　最后更新：2026-12-14

---

## 一、项目定位

Windows 桌面音乐播放器，聚合多个公开音源，支持搜索、歌单、每日推荐、歌词（含逐字）、桌面歌词、下载、自动更新。

架构上分两层：

- **宿主层**：WinUI 3 桌面窗口（原生壳、托盘、桌面歌词窗口、系统媒体控制）
- **引擎层**：C# 进程内 HTTP 服务（`http://127.0.0.1:<随机端口>/`），对外暴露 `/api/*`
- **界面层**：跑在 WebView2 里的纯前端（HTML/CSS/JS），只通过 `/api/*` 与引擎通信

**关键设计：引擎的 URL 与旧 Node 引擎完全一致**，所以前端 5000+ 行 JS 在从 Node 迁移到 C# 的过程中零改动。

---

## 二、技术栈与工程结构

### 2.1 技术栈

| 层 | 技术 | 备注 |
|---|---|---|
| 宿主 | WinUI 3 + Windows App SDK 1.7 | `net9.0-windows10.0.19041.0`，自包含部署 |
| 运行时 | .NET 9 | 随包发布，用户无需装 .NET |
| WebView | WebView2（Edge 内核） | 界面与本机截图/扫码依赖它 |
| 引擎 HTTP | **`TcpListener` 手写 HTTP/1.1** | 见 2.3，绝对不要换成 HttpListener |
| 打包 | MSIX（自签名） | 只出安装版，不再发布绿色版 |

### 2.2 目录结构（只列 PC 端）

```
src/                         宿主（WinUI 3）+ 引擎
  App.xaml(.cs)              应用入口
  MainWindow.xaml(.cs)       主窗口、托盘、SMTC、桌面歌词调度（1033 行）
  EngineHost.cs              引擎启动与各源注册
  TrayIcon.cs                托盘图标
  LyricHost.cs               桌面歌词（Win32 分层窗口，836 行）
  Engine/
    CzHttpServer.cs          HTTP 基座（TcpListener）
    CzHttpTypes.cs           请求/响应封装
    CzRuntime.cs             路径、日志(CzLog)、token
    CzEngine.cs              源注册与路由分发
    CzMediaProxy.cs          图片/音频/视频代理（Range 支持）
    ParamCrypto.cs           weapi 加密
    QrCode.cs                二维码生成（507 行）
    BrowserBridge.cs         后台 Edge 浏览器桥（623 行）
    Sources/
      SourceA.cs             云端曲库（1807 行）
      SourceB.cs             视频音源（1176 行）
      SourceC.cs             正版曲库（1661 行）
      CloudHttp.cs           带 cookie/重试的 HTTP 客户端
      QqHttp.cs              正版曲库专用 HTTP
      LyricParsers.cs        LRC / 逐字歌词解析
      DownloadManager.cs     歌曲下载
      UpdateManager.cs       应用自动更新（691 行）

engine/src/                  前端（WebView2 内运行）
  index.html                 单页结构（535 行）
  app.js                     全部界面逻辑（5174 行）
  styles.css                 样式（1541 行）
  mobile.css / mobile.js     窄窗口（≤760px）适配，属于 PC 端，不是手机工程

tools/                       开发工具（不打包进安装包）
  engine-serve/              独立起引擎的调试宿主（调前端必用）
  engine-check/              引擎自检（53 项，比构建整个 App 快得多）
  crypto-proof/              weapi 加密与 JS 实现逐字节对比
  qr-proof/                  二维码生成对比
  release-publish.js         发 GitHub Release
  cdp.js / ui-shot.js        UI 截图与调试

build/                       打包用（AppxManifest.xml、使用说明、安装/卸载 bat）
release.sh                   一键构建 + 签名 + 汇总 MSIX
bump-version.sh              版本号同步（version.txt → csproj → AppxManifest）
```

### 2.3 为什么是 TcpListener 而不是 HttpListener（重要）

`HttpListener` 对非管理员进程需要事先执行 `netsh http add urlacl` 注册 URL ACL。用户装完应用第一次启动就会因为没提权而失败，体验上等于装不上。

`TcpListener` 是纯 socket，**免提权**，而且能精确控制 `Range` 流式响应（音视频拖动进度条依赖这个）。

代码位置：`src/Engine/CzHttpServer.cs`。文件头有注释说明，改之前先看那段注释。

---

## 三、引擎接口全景（62 个路由）

### 3.1 视频音源（SourceB，路由前缀 `/api/`，14 个）

```
/api/status              登录态 + 用户资料
/api/qr/generate         登录二维码生成
/api/qr/poll             二维码轮询
/api/logout              退出登录
/api/search              视频搜索（分页）
/api/suggest             搜索联想
/api/recommend           推荐
/api/radio               电台模式
/api/video               视频详情
/api/fallback            按「歌名+歌手+时长」找替代音源
/api/subtitle            视频 CC 字幕（注意：歌词已不再使用它，见 6.2）
/api/fav/folders         收藏夹列表
/api/fav/songs           收藏夹内视频
/api/mv                  MV 搜索
```

### 3.2 云端曲库（SourceA，前缀 `/api/nc/`，22 个）

```
/api/nc/status            登录态
/api/nc/qr/generate       二维码
/api/nc/qr/poll           轮询
/api/nc/scan-info         扫码状态详情
/api/nc/browser-login     浏览器登录（绕过风控）
/api/nc/import-cookie     粘贴 Cookie 登录
/api/nc/logout            退出
/api/nc/search            搜索歌曲
/api/nc/search-playlist   搜索歌单
/api/nc/search-artist     搜索歌手   ← 1.12.0.0 新增
/api/nc/artist-songs      歌手热门歌曲 ← 1.12.0.0 新增
/api/nc/suggest           联想
/api/nc/recommend         每日推荐
/api/nc/playlist          歌单详情
/api/nc/toplist           排行榜
/api/nc/user-playlists    我的歌单
/api/nc/likelist          我喜欢的
/api/nc/songurl           播放地址
/api/nc/stream            音频流（Range）
/api/nc/lyric             歌词（整首）
/api/nc/lyric-match       **跨源歌词匹配**（核心，见 6.2）
/api/nc/comments          评论
```

### 3.3 正版曲库（SourceC，前缀 `/api/qq/`，16 个）

```
/api/qq/status | qr/generate | qr/poll | import-cookie | logout
/api/qq/search | search-playlist | search-artist | artist-songs
/api/qq/playlist | playlists | toplist | comments
/api/qq/url | stream | lyric
```

### 3.4 下载与更新（9 个）

```
/api/dl/start | list | cancel | remove | file       歌曲下载
/api/update/check | download | progress | install | reset   应用更新
```

---

## 四、前端架构（engine/src/app.js）

### 4.1 组织方式

单个 5174 行的 IIFE 脚本，无框架、无构建步骤。所有函数挂在全局作用域，靠命名约定分区（`/* ===== 区名 ===== */`）。

**没有模块系统**，加功能时直接改这一个文件。改动前必须 `node --check engine/src/app.js` 做语法检查。

### 4.2 视图路由

```js
const views = ['discover','search','favorite','history','playlists',
               'bili-fav','nc-fav','qq-fav','pl-detail','comments',
               'mv','downloads','eq','settings'];
```

`go(view)` 切换 `.view` 的 `display`。`pl-detail` 是复用度最高的二级页——歌单详情、歌手页、收藏夹详情都复用它，靠 `pdState.kind` 区分：

```js
const PD_KIND = { nc:'歌单', bili:'收藏夹', local:'本机歌单', artist:'歌手' };
```

**新增这类页面时，优先复用 `pdState` + `renderPdHead()` + `renderSimple()`，不要新写一套列表渲染。**

### 4.3 列表渲染的唯一入口

```js
renderSimple(el, list, emptyText)   // 全部歌曲列表走这里
getList(name)                        // 列表名 → 数组的唯一映射
```

`getList` 支持动态列表名（如 `pl-<id>` 指向本机歌单）。**不要绕开它在别处另建列表映射**，否则点播放会取错队列。

### 4.4 音源判定

```js
songSource(song)   // 唯一入口
```

优先级：`originSource`（导入时显式写） > `source` > id 前缀（`nc-`/`qq-`/`bv`）> 默认视频音源。

**播放时永远优先用原平台的源**：原平台能播就直接用（画质/歌词/音质原生）；放不了才用歌名去视频音源找替代。

### 4.5 搜索的三分类

`searchType` 有 `song` / `playlist` / `artist` 三种，三者共用 `view-search` 一块区域，各有独立容器：

| 类型 | 容器 | 布局 |
|---|---|---|
| 歌曲 | `#searchList` | 三源分列（`.sr-grid-3`），列内滚动 |
| 歌单 | `#searchPlGrid` | 双源分列（`.sr-grid-2`），卡片网格 |
| 歌手 | `#searchArGrid` | 双源分列，圆形头像卡片 |

**切换分类时必须把非当前类型的容器全部 `display:none`**，否则会残留空网格撑出高度。代码在 `doSearch()` 开头统一处理。

---

## 五、关键实现细节（踩过的坑，务必保留）

### 5.1 卡片文字被裁（两次返工）

**症状**：推荐卡片文字下半截看不见。

**真因**：不是第三行的问题，是**第二行歌手名**。它用 `line-height: normal`，11.5px 字号只算出 15px 行盒，中文字形的 descent 超出行盒，被三行共有的 `overflow: hidden` 切掉下半截。

**修法**：三行统一给显式行高（歌名 1.45 / 歌手 1.5 / 理由 1.55），加 `.dr-card-song > * { flex: 0 0 auto }` 禁止纵向压缩，卡片 `padding-bottom: 4px`。

> ⚠️ 排查口诀：**「文字被裁」先量每一行的 `行盒高度 - 字号`**，差值是 2~3px 就是它，不要只看最末一行。

### 5.2 收藏歌单读不出来（边遍历边修改集合）

```csharp
// ❌ 错：一边遍历 fav，一边往 fav 里 add
foreach (var x in fav) { if (...) fav.Add(x.DeepClone()); }

// ✅ 对：先收集到新集合再整体赋值
var uniq = new JsonArray();
foreach (var x in raw) { if (...) uniq.Add(x.DeepClone()); }
fav = uniq;
```

`JsonArray` 在遍历中自增会抛「集合已修改」，而外层是 `catch { }`，异常被静默吞掉 → 收藏歌单永远读不出来，界面完全看不出错。

**修完后**：异常不再吞，写 `CzLog.Error` 并把 `favError` 带回前端。副标题把「自建 N / 收藏 M」分开报，避免用户看到 0 以为是漏读。

> ⚠️ **规则：不要写空 catch `catch { }` 吞异常。** 至少要 `catch (Exception ex) { CzLog.Error(...) }`。

### 5.3 卡片被拉满整列

歌手卡如果沿用歌单卡的网格 `repeat(auto-fill, minmax(180px, 1fr))`，两列各 500px 时只放得下 1 个，头像被拉到整列宽（一张脸占满半屏）。

**修法**：给该网格单独设更小的 `minmax`（歌手卡 104px）。**改网格前先用 Playwright 量一下实际卡片宽度。**

### 5.4 窄窗口适配（≤760px）

`engine/src/mobile.css` + `mobile.js` 负责：侧栏变抽屉、汉堡按钮、播放条高度自适应、搜索面板自动收起。

**注意**：这是 PC 端**把窗口拉窄**时的适配，不是手机工程。媒体查询的优先级问题踩过——外层 `.login-hub .hub-user{height:168px}` 这类**带前缀的选择器权重高于媒体查询里的单类选择器**，导致窄屏布局被顶回去。窄屏规则要在媒体查询里用**同等权重**（也带父级前缀）才压得住。

---

## 六、歌词系统（最复杂的一块）

### 6.1 三种歌词来源

| 类型 | 说明 | `type` 值 |
|---|---|---|
| 逐字歌词 | 卡拉 OK 效果，每字有时间轴 | `yrc` / `ttml` |
| 逐行歌词 | 传统 LRC | `lrc` |
| 无 | — | `""` |

前端渲染在 `applyLyricResult(r, via)`，`via` 决定脚注文案（`match` / `qq` / `netease` / `cc`）。

### 6.2 跨源歌词匹配（`MatchLyricAsync`，SourceA.cs）

**这是 1.12.0.2 重写的核心。改之前必须读完这段。**

#### 旧实现的两个死穴

**① 源顺序锁死**

```csharp
// ❌ 旧代码：外层按源分批，内层在源内排序
foreach (var prov in providers) {
    foreach (var s in scored.Take(4)) { if (有词) return hit; }
    if (scored.Count > 0) fallbackMsg = "...该平台未提供歌词";
}
```

第一个源只要搜到同名歌（**哪怕它没词**）就 `return`，第二个源永远轮不到。

**② 歌手闸门过死**

```csharp
if (artistScore == 0) continue;   // ❌ 歌手对不上就排除
```

同名歌在不同平台常由不同歌手演绎。实测「伤心剖半 - 谭歌」全网只有邓典/阿杰/那艺娜/韩凯的版本有词，这条规则让这首歌**在任何平台都拿不到歌词**。

#### 现行设计

**候选池 + 统一排序**：

```csharp
// 1. 所有源都搜一遍，候选全部塞进 pool，每项带自己的来源
var pool = new List<(JsonObject c, string prov, int sc, double delta, int pref)>();
foreach (var prov in LyricProviders.All) {
    // ... 搜索、打分
    pool.Add((cand, prov.SourceId, score, delta, pref));
}

// 2. 按总分横着排，谁分高先试谁 —— 跨平台换源成了自然结果
pool.Sort((x, y) => { /* 分数↓ → 时长差↑ → 源偏好 */ });

// 3. 依次取词，用候选自己的来源
foreach (var item in pool) {
    if (skip.Contains(id)) continue;
    if (probed >= 12) break;                    // MAX_PROBE 上限
    var prov = bySource[item.prov];
    p = await prov.LyricByIdAsync(rawId);
    if (p.lines.Count >= 3) return hit;         // 少于 3 行算"poor"，先兜着
}
```

**打分规则（`ScoreOne`）**：

| 维度 | 得分 | 说明 |
|---|---|---|
| 歌名完全一致 | 100 | `nt == nName` |
| 歌名是原串后缀 | 85 | — |
| 原串包含歌名 | 75 | — |
| 互相包含 | 60 | — |
| 歌手命中 | +40 | 任一歌手名相同 |
| 歌手部分包含 | +25 | 长名互相包含 |
| **歌手对不上但时长差 ≤3s** | **+18** | ⭐ 关键档位 |
| 时长兼容 | +10 | 容差 `min(max(7s, 6%), 15s)` |
| 播放量 | +0~4 | `log10(play)` |

**18 分低于 40 分**，保证原版永远排在前面，只在完全找不到原版时才退让给同曲异人的版本。

**其他细节**：
- `MAX_PROBE = 12`：不设上限的话，「重新匹配」会把几十个同分翻唱一路试过去，每试一个一次网络请求，卡好几秒
- `noLyricBySource`：按源分别记「搜到但没词」的原因，不再互相覆盖
- `SourceLabel()`：把 `qq` → 「正版曲库」、`nc` → 「云端曲库」，不把内部 id 露给用户

#### 实测结果

| 场景 | 结果 |
|---|---|
| 「伤心剖半 / 谭歌 / 2:52」初始 | 返回「没有可用歌词」 |
| 改后第 1 次匹配 | `qq-001sir4q2AgkRb` 韩凯版，41 行 |
| 第 2 次（`exclude=qq-...`） | **`nc-2645863649` 邓典版，55 行**（跨源生效） |
| 第 3 次 | `nc-2657091824` 那艺娜版，49 行 |

### 6.3 「重新匹配」的前端约定

```js
async function rematchLyric() {
  const s = current;
  if (!s) { toast('还没有播放歌曲'); return; }   // ⚠️ 静默返回
  // 带上已试过的 id 列表 exclude，点一次换一个候选
}
```

> ⚠️ **测试这个功能必须走真实播放路径**（`playSong`）。如果绕过播放直接调 `loadLyrics`，`current` 为 `null`，函数第一行就静默 return，**一个请求都不会发**——我在这上面浪费过一轮排查。

**`exclude` 计数会重置是既有行为**：`applyLyricResult` 里有 `lyricExclude = []`（换歌时清空），每次成功走完就清了计数。但传给接口的 `exclude` 是对的。

### 6.4 视频音源不再用 CC 字幕当歌词

**用户的原始反馈**：播放《轨迹》时歌词显示「兄弟们啊 / 来开锁了 / 老板啊」——那是视频音源的 CC 字幕（某段开锁视频的对白）。

**修法**（`loadLyrics` 里）：

```js
/* 视频音源不用 CC 字幕当歌词。
 * CC 字幕是视频内容本身（开箱、解说、剧情片段），跟这首歌没关系。 */
r = null; via = '';
```

统一走「歌名 + 歌手 + 时长」到正版曲库匹配，匹配不到就明说没歌词，提示可用「重新匹配」换候选。

字幕接口 `/api/subtitle` 保留在引擎里，只是歌词不再用它。

---

## 七、账号与登录（三源登录面板）

### 7.1 结构

侧栏底部那个账号胶囊 → 点开 `#loginHub` 面板 → **三个源并排，各扫各的**。

```js
/* 真实代码里的 label 值（内部标识用 bili/nc/qq，label 是界面显示文字） */
const HUB_SOURCES = [
  { key:'bili',    label:'<视频音源>',  base:'/api',    status:'/api/status' },
  { key:'netease', label:'<云端曲库>',  base:'/api/nc', status:'/api/nc/status' },
  { key:'qq',      label:'<正版曲库>',  base:'/api/qq', status:'/api/qq/status' }
];
```

> 注：`label` 是界面显示文字，按合规红线应写中性词（如「音源一/二/三」或「视频音源 / 云端曲库 / 正版曲库」）。`key` 与 `base` 是内部协议标识，**不能改**（前端与引擎全依赖这些值）。

| 状态 | 显示 |
|---|---|
| 已登录 | 头像 + 昵称 + 会员标记 + 「已登录」+ 退出按钮 |
| 未登录 | 二维码 + 状态文字 + 刷新按钮 |

### 7.2 实现要点

- **每个源独立轮询**，存在 `hubPollers` 字典里。关闭面板（× / 点遮罩）必须 `hubStopAll()` 清掉所有定时器，否则关窗后还在后台打接口
- **某一列登录成功后只重绘该列**（`renderLoginHub()`），不重建整个面板，避免另外两列的二维码白白重取
- **三列等高等宽**：已登录列用 168px 内容区与二维码块对齐，按钮统一贴底（`margin-top:auto`）
- 窄屏（≤780px）：纵向堆叠，操作按钮独占一行右对齐

### 7.3 登录方式（各源不同）

| 源 | 方式 | 注意 |
|---|---|---|
| 视频音源 | 扫码（WebView） | — |
| 云端曲库 | 扫码（后台 Edge）+ 浏览器登录 + 粘贴 Cookie | 扫码常被 8821 风控拦截，需备选方案 |
| 正版曲库 | 扫码（网页登录换凭证） | 换凭证失败时直接摊开「粘贴 Cookie」 |

**为什么云端曲库要用后台 Edge**：直连扫码会触发账号级风控（8821）。用本机 Edge 内核带真实指纹完成扫码，登录窗口全程不弹出。代码在 `BrowserBridge.cs`。

---

## 八、自动更新系统

### 8.1 现状（`UpdateManager.cs`）

接口：

```
/api/update/check     查最新 Release（Atom 订阅源 + api 双路并发）
/api/update/download  开始下载
/api/update/progress  查进度
/api/update/install   安装（交给宿主打开 msix）
/api/update/reset     清空状态
```

**下载实现（已有多线程）**：

| 参数 | 值 | 位置 |
|---|---|---|
| 并发线程数 | `Threads = 6` | 第 31 行 |
| 分片大小 | `SliceSize = 8MB` | 第 32 行 |
| 流式块大小 | `StreamChunk = 1MB` | 第 33 行 |
| 镜像源 | `ghfast.top` / `gh-proxy.com` / `ghproxy.net` + 直连 | 第 37-42 行 |

- 多个镜像并发抢分片，按实测速度动态选线路
- 分片失败自动换镜像重试（`attempts = max(3, pool.Count*2)`）
- 用 `RandomAccess.WriteAsync` 按偏移写，无需内存缓冲整包
- 进度与速度每 2 秒更新一次到 state

**查版本是双路并发**：GitHub Atom 订阅源（不限流但慢）+ REST api（快但可能 403/429），先成功的赢。

> ⚠️ **本机 curl 连不通 `api.github.com` / `uploads.github.com`，必须用 Node fetch，且要 `dns.setDefaultResultOrder('ipv4first')`**，否则会走 IPv6 导致超时。

### 8.2 已知待优化点（用户 2026-12-14 提出）

用户要求：**「在应用里就能下载，以进度条的方式，速度要最快」**。

现状盘点：

| 项 | 状态 |
|---|---|
| 应用内下载 | ✅ 已有（`/api/update/download`） |
| 进度显示 | ⚠️ **只有文字**，没有进度条图形 |
| 多线程 | ✅ 已有 6 线程分片 |
| 速度显示 | ✅ 有（每 2 秒刷新 MB/s） |

**待做**：

1. **进度条 UI**：`#updateProgress` 目前是纯文本 `<div>`，需要改成图形进度条（带百分比、已下/总量、速度）
2. **提速方向**（未验证，需实测取舍）：
   - 线程数 6 → 8~16（要看镜像是否限流，GitHub 单连接受限但多连接通常有效）
   - 分片 8MB → 2~4MB（分片小、并发高，对不稳定线路更友好，减少单分片失败的影响）
   - 多镜像并发已实现，可加「同时从 2 个镜像拉同一分片，取先到的」（需去重逻辑）
   - 断点续传：目前中断后重新开始，可改成读已有部分续传
3. **安装后重启**：当前 `autoInstall` 会调 `/api/update/reset` 再退出自身，逻辑已通

---

## 九、构建与发布

### 9.1 本地构建

```bash
bash bump-version.sh 1.12.0.4    # 版本号同步：version.txt → csproj → AppxManifest
bash release.sh                  # 构建 + 签名 + 汇总到 发布/
```

产物：`发布/橙汁音乐_<版本>_x64.msix`（约 66MB）

### 9.2 发布到 GitHub

```bash
# 取 token
GH_TOKEN="$(printf 'protocol=https\nhost=github.com\n\n' | git credential fill | sed -n 's/^password=//p')" \
  node tools/release-publish.js
```

脚本会自动：创建 Release（已存在则复用并更新文案）→ 删旧同名 asset → 上传 msix + cer。

**版本号从 `version.txt` 读**，不再写死（此前写死 1.9.25.0 导致线上版本长期不更新）。

### 9.3 发版前必查（硬性）

- [ ] **合规**：Release 文案 / README / 使用说明里**不得出现具体音源平台名**，统一用「音源」「公开音源」「双列」。发版前 grep 一遍（把已知的平台名逐个搜，确认只出现在内部代码标识里）：
  ```bash
  grep -n "B站\|B 站\|QQ音乐\|QQ 音乐\|网易云\|哔哩" tools/release-publish.js
  ```
- [ ] **asset 名必须英文**（GitHub 会剔除非 ASCII 字符）
- [ ] **提交前 `git status` 检查**，不要闭眼 `git add -A`

### 9.4 版本历史（PC 端）

| 版本 | 主要变化 | 包大小 |
|---|---|---|
| 1.9.25.0 | C# 引擎全面替换 Node 的首个正式包 | 97.8MB |
| 1.10.0.0 | 引擎 C# 化完成 + 三处稳定性修复 | ~65MB |
| 1.12.0.0 | 反馈三条修复（歌词来源 / 卡片裁字 / 歌手搜索）+ 停止发布绿色版 | 65.1MB |
| 1.12.0.1 | 收藏歌单静默失败修复 | 65.1MB |
| 1.12.0.2 | 跨源歌词匹配（候选池 + 放宽歌手闸门） | 65.1MB |
| 1.12.0.3 | 三源登录面板 | 65.1MB |

---

## 十、踩坑清单（新会话必读）

### 10.1 编译 / 进程

| 问题 | 原因 | 解法 |
|---|---|---|
| `MSB3021/MSB3027 文件被锁定` | `engine-serve.exe` 还在跑 | 先 `Stop-Process engine-serve` 再编译 |
| 编译很慢 | 构建整个 WinUI App | 用 `dotnet build tools/engine-serve` 只编引擎（快得多） |

### 10.2 Git

| 问题 | 原因 | 解法 |
|---|---|---|
| 推送报 `HTTP2 framing layer` / `502` | 本机代理时通时断 | 重试；或 `env -u HTTP_PROXY ... git push` |
| 推送被拒 `non-fast-forward` | 历史重建过 | 确认备份后 `--force-with-lease` |
| 误把手机工程提交进去 | 用了 `git add -A` | **永远先 `git status`**；`.gitignore` 已加防御 |

### 10.3 前端调试

| 问题 | 解法 |
|---|---|
| 改完 JS 语法错误但页面白屏 | `node --check engine/src/app.js` |
| 想验证某个函数 | Playwright 打开 `http://127.0.0.1:2731/`，`p.evaluate(() => 函数名())` |
| 模态框里的元素点不到 | 面板没打开 → 元素 `outside of viewport`。先 `p.evaluate(() => openXxx())` |
| 需要真实数据 | `tools/engine-serve` + 指向真实数据目录（含 cookies） |

### 10.4 测量优先于猜测

多次返工都源于「看起来是 A，实际是 B」。**定位 UI 问题一定要先量**：

```js
// 量行盒溢出
const lh = parseFloat(getComputedStyle(el).lineHeight);
const fs = parseFloat(getComputedStyle(el).fontSize);
console.log('行盒 - 字号 =', lh - fs);   // <3px 就要怀疑

// 量对齐
[...document.querySelectorAll('.col')].map(e => e.getBoundingClientRect().top);
```

---

## 十一、编码约定

### 11.1 必须遵守

1. **合规红线**：对外可见文字不出现具体音源平台名（见 9.3）
2. **异常不吞**：禁止空 `catch { }`，至少写 `CzLog.Error`
3. **列表渲染走唯一入口**：`renderSimple` / `getList`，不另起炉灶
4. **音源判定走 `songSource()`**：不在别处另写一套
5. **注释写「为什么」**：本项目注释密度高是刻意为之，几乎每个非显然的判断都写了原因（尤其踩过坑的地方）。**改代码时不要删这些注释。**

### 11.2 建议

- 新页面优先复用 `pl-detail`（`pdState` + `renderPdHead`）
- 新接口保持 `/api/<源>/<动作>` 命名，与既有 62 个路由风格一致
- 改 UI 后跑一次 `node tools/ui-shot.js` 或 Playwright 截图自查
- 改引擎后跑 `tools/engine-check`（53 项自检）确认没破坏既有行为

---

## 十二、常见任务指引

| 想做什么 | 从哪里下手 |
|---|---|
| 加一个新的音源 | `src/Engine/Sources/` 新建 `SourceX.cs` 实现 `ICzSource`，在 `EngineHost.cs` 注册；前端加 tab |
| 改歌词匹配规则 | `SourceA.cs` 的 `MatchLyricAsync` + `ScoreOne`，**先读 6.2** |
| 改界面布局 | `engine/src/styles.css`（先用 Playwright 量尺寸） |
| 加搜索分类 | `doSearch()` 里加分支 + `#searchTabs` 加按钮 + 新容器，注意开头要 hide 其它容器 |
| 改下载速度 | `UpdateManager.cs` 的 `Threads` / `SliceSize`，见 8.2 |
| 加自动更新之外的下载 | 参考 `DownloadManager.cs`（歌曲下载，单流 + Range 边下边播） |
| 调试引擎接口 | `tools/engine-serve` 起来，直接 curl `http://127.0.0.1:<port>/api/...` |

---

## 十三、环境信息（本机）

| 项 | 值 |
|---|---|
| 仓库 | `huazhuangwuhui/orange-music`（public） |
| 当前版本 | 1.12.0.3 |
| 数据目录 | `%LOCALAPPDATA%\OrangeJuiceMusic\`（cookies / library.json / 日志） |
| 安装位置 | `C:\Program Files\WindowsApps\OrangeJuiceMusic.ChengzhiMusic_*` |
| 引擎端口 | 启动时随机分配，看 `startup.log` 的 `engine: 进程内引擎已启动 http://127.0.0.1:<port>/` |
| 日志 | `%LOCALAPPDATA%\OrangeJuiceMusic\startup.log`（启动）+ `data\app-error.log`（异常） |

**取真实登录态数据做调试**：把 `%LOCALAPPDATA%\OrangeJuiceMusic\data\*cookies*.json` 复制到临时目录，用 `tools/engine-serve <临时目录>` 起服务。**不要直接对生产数据目录做破坏性操作。**

---

*本报告只覆盖 PC 端。手机工程在独立仓库，与此无关，不要基于本报告去动它。*
