# 云端索引服务（index-cloud）

橙汁音乐「方案 C」的服务端原型：把桌面端进程内的 `TrackIndexService` 原样抬成独立 HTTP 服务，
手机端只需当瘦客户端调接口，本地只内置一小包「热门前 N 首」精简索引，长尾与歌手全量走云端。

- 与桌面端**共用同一份源码**（`src/Engine/Sources/TrackIndexService.cs` 等，编译时直接链接），搜索打分、热度排序、实时纠偏、封面补全、歌手按需补全逻辑完全一致，不存在两份实现漂移。
- 接口契约与桌面端 `/api/index/*` **完全相同**，客户端接入只是把 base URL 从 `http://127.0.0.1:端口` 换成服务地址。
- 服务器上只有一份 24 MB 索引文件 + 进程内存（约 300 MB），单实例即可服务多端。

## 快速开始（本地）

```bash
# 编译
dotnet build tools/index-cloud/index-cloud.csproj -c Release

# 启动（首次会把 --seed 的索引放进数据目录）
dotnet tools/index-cloud/bin/Release/net9.0/index-cloud.dll \
  --data Temp/cloud-data --seed devdata/index-tracks.txt --port 8787
curl http://127.0.0.1:8787/health
```

带密钥与跨域（模拟线上）：

```bash
dotnet tools/index-cloud/bin/Release/net9.0/index-cloud.dll \
  --data Temp/cloud-data --seed devdata/index-tracks.txt --port 8787 \
  --key 换成你的密钥 --cors "*"
```

参数（括号内为同名环境变量）：

| 参数 | 说明 | 默认 |
|---|---|---|
| `--data <dir>`（`CZ_DATA`） | 数据目录，放 `index-tracks.txt`，运行期增量也写这里 | `./data` |
| `--port <port>`（`CZ_INDEX_PORT`） | 监听端口（监听 `0.0.0.0`） | `8787` |
| `--seed <file>`（`CZ_INDEX_SEED`） | 数据目录里没有索引时，把该文件拷进去 | — |
| `--key <key>`（`CZ_INDEX_KEY`） | API 密钥；不设则本地免鉴权 | 空 |
| `--cors <list>`（`CZ_INDEX_CORS`） | `*` 或逗号分隔的 Origin 白名单 | 空（不放行跨域） |
| （`CZ_INDEX_LIVE_BASE`） | 指向一个完整橙汁引擎（带 `/api/nc|qq/search`），启用实时补搜；不设则只用离线索引 + 内置直连纠偏 | 空 |

## 接口

| 路径 | 鉴权 | 说明 |
|---|---|---|
| `GET /health` | 免 | 健康检查，返回 `version`（索引指纹）与 `uptimeSec` |
| `GET /api/index/meta` | 要 | 索引版本 `version`（seed+fallback 的 sha256 前 16 位，文件变了自动重算）、`schema`、热包参数 |
| `GET /api/index/status` | 要 | 条目总数 / 内置数 / 补全数 |
| `GET /api/index/search?keyword=&n=20&page=1&heat=1` | 要 | 搜索（与桌面端同参数同返回，含实时纠偏与原唱补缺） |
| `GET /api/index/artists?keyword=&n=12` | 要 | 按歌手名聚合 |
| `GET /api/index/artist-songs?name=&n=500` | 要 | 歌手全部曲目（按热度降序，带 `cover`） |
| `GET /api/index/covers?ids=a,b,c` | 要 | 批量补全封面 URL（≤40 个/次） |
| `GET /api/index/artist-fill?name=&force=1` | 要 | 稀疏歌手按需从公开音源补全全部专辑曲目（落盘 `index-fallback.txt`） |
| `GET /api/index/reload` | 要 | 重读数据目录重新加载索引（更新索引文件后调它，无需要重启） |
| `GET /api/index/pack?n=20000` | 要 | **精简热包**：按热度降序取前 n 首，输出 `title\|author\|\|sec\|heat`（5 列、专辑列为空，与现有 5 列解析器直接兼容），默认 gzip；`plain=1` 返回明文 |

鉴权方式（任选其一）：`X-CZ-Key: <key>` 头、`Authorization: Bearer <key>`、`?key=<key>`。`/health` 与所有 `OPTIONS` 预检永远放行。
`pack` 响应头：`ETag`、`X-CZ-Count`、`X-CZ-Version`、`X-CZ-Schema: slim5-empty-album`、`Cache-Control: public, max-age=300`；`n` 被钳制在 500~200000。

## 方案 C 客户端接入（给手机端）

1. **首次启动 / 版本检查**：`GET /api/index/meta` 拿 `version`。与本地已内置热包的版本不一致时，下载 `GET /api/index/pack?n=20000`（gzip 约 0.3 MB），解出 `title|author||sec|heat` 直接作为本地索引（与 PC 端 `index-tracks.txt` 相同解析器，专辑列为空不影响排序）。
2. **搜索**：先用本地热包（毫秒级、离线可用）；本地命中不足或在搜冷门词/歌手全量时，请求云端 `GET /api/index/search`。合并去重时以云端返回为准即可。
3. **歌手页**：`GET /api/index/artists` → `GET /api/index/artist-songs`；返回里 `total < 80` 说明是稀疏歌手，调 `GET /api/index/artist-fill?name=...` 补全后重新拉 `artist-songs`（与桌面端 `openArtist` 的流程一致）。
4. **封面**：收集列表里 `idx-` 开头的 id，批量 `GET /api/index/covers?ids=...` 回填（与桌面端 `hydrateIndexCovers` 一致）。

> 当前原型未改手机端仓库，也不改 PC 端（PC 仍走本地全量索引）；PC 端后续可选把 `_baseUrl` 指到云端，享受「更新索引不用发版」。

## 部署

### Docker

```bash
docker build -f tools/index-cloud/Dockerfile -t cz-index-cloud .
docker run -d --name cz-index-cloud -p 8787:8787 \
  -v cz-index-data:/data \
  -v /宿主机路径/index-tracks.txt:/data/index-tracks.txt:ro \
  -e CZ_INDEX_KEY=改成你的密钥 \
  cz-index-cloud
```

> 数据目录里若已有 `index-tracks.txt` 就不会再拷种子；更新索引 = 替换 `/data/index-tracks.txt` 后 `curl -H "X-CZ-Key: <key>" http://127.0.0.1:8787/api/index/reload`。

### 直接发布（Linux 服务器 / 云主机）

```bash
dotnet publish tools/index-cloud/index-cloud.csproj -c Release -r linux-x64 --self-contained false -o out/index-cloud
# 服务器上：dotnet out/index-cloud/index-cloud.dll --data /srv/cz-index --port 8787 --key <key>
```

或框架依赖发布加 `--self-contained true` 打单文件，不依赖目标机安装 .NET。公网部署请放在 HTTPS 反代（Caddy/Nginx）后面，并务必设置 `--key`。

## 验证

```bash
# 服务启动后（带 key 时传 CZ_INDEX_KEY）
CZ_INDEX_URL=http://127.0.0.1:8787 CZ_INDEX_KEY=你的密钥 node tools/index-cloud/smoke.js
```

`smoke.js` 覆盖：健康检查、401/200 鉴权、三首经典原唱排序、歌手聚合与歌手曲目、封面、meta 版本、热包 gzip/行数/列数/热度降序/下限钳制、CORS 预检、404。

另有一条手工验证过的兼容性结论：把 `pack?n=20000&plain=1` 的输出直接当作 `index-tracks.txt` 喂给引擎，`total` 18965（包内 2 万行经引擎二次归并），搜《晴天》→ 周杰伦第一、《吻得太逼真》→ 张敬轩第一，说明内置热包与现有解析/排序完全兼容。

## 当前原型边界

- 单实例；`index-fallback.txt`（实时补回 / 歌手补全产生的增量）只落本机磁盘，多实例部署需要换成共享存储或各自独立。
- 无内置 TLS、无限流；公网用反代 + `--key`。
- 依赖回源（QQ 实时纠偏 `search_cp`、封面 `y.gtimg.cn`、`/artist-fill`）需要服务器能出网；纯内网离线环境这些功能会优雅降级（搜索仍用离线索引）。
- `CZ_INDEX_LIVE_BASE` 未指向完整引擎时，`/api/index/fallback` 的实时多源补搜为空（离线索引 + 原唱补缺不受影响）。
- `pack` 未实现 `If-None-Match`/304，客户端可用 `ETag` + `meta.version` 自行做缓存判断。
