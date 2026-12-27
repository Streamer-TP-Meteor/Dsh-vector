# dsh-vector-memory

[![ci](https://github.com/Streamer-TP-Meteor/Dsh-vector/actions/workflows/ci.yml/badge.svg)](https://github.com/Streamer-TP-Meteor/Dsh-vector/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

给 [DSH](https://github.com/deepseek-ai/deepseek-harness) 的本地语义记忆层：**Qwen3-Embedding-0.6B（1024 维，CPU）+ BM25 混合检索 + 可选 Qwen3-Reranker-0.6B 重排**。全部离线运行（服务只监听 `127.0.0.1`），不联网、不上传、不需要 API key。

版本 **3.2.1** · 需要 DSH `>=0.2.2-rc.0`（实测宿主见 `package.json` 的 `dshCompat.verifiedOn`）、Node `^22.19.0 || >=24.0.0`、Python 3.10+（推荐 3.12）。引擎随插件包分发，安装时不需要再单独拷 skill 目录。

本说明只保留使用所需内容；完整变更见 [CHANGELOG.md](CHANGELOG.md)，安装排错见 [INSTALL.md](INSTALL.md)，安全边界见 [SECURITY.md](SECURITY.md)。

## 它解决什么

- 长对话窗口有限，早期决定、踩过的坑和约定容易丢。插件把 `memory/*.md`、项目文档切块索引，按需检索并带出 `文件:行号` 出处。
- 会话首轮可自动带上最相关片段，不需要模型主动调用；需要深挖时再调工具。
- 可选的会话归档把历史会话变成可检索的卡片和原文，换会话、换项目、跨盘都能找回上下文。
- 新装默认不把会话正文落盘（`handoff.auto_archive=false`）；打开后会明文写入 `<data_dir>\transcripts\`，只能手动清理。

## 主要功能

- **混合检索**：Qwen3-Embedding 向量 + BM25（字/双字），RRF 融合；可选重排默认关闭。
- **增量索引**：按内容哈希缓存向量，只算变动内容；支持按单个项目源重建。
- **统一检索**：`vmemory_recall` 一次查文档、文件卡、目录卡、会话卡片与归档原文，结果分区返回。
- **跨盘项目**：会话落在哪个目录就自动登记为项目源（受项目索引领地设置约束）。
- **可开关、可视化**：输入框旁的「记忆」按钮按会话开关和选范围；设置页含状态、检索测试、参数、项目、维护。
- **离线、可随宿主退出**：除安装期下载依赖/模型外不联网；看门狗在 DSH 退出后约 3 秒停止服务。

## 安装（Windows，无需管理员）

1. 把发布包解压到任意目录（例如 `<插件目录>`），应能看到 `engine\`、`src\`、`scripts\`。
2. 在该目录运行安装脚本，创建私有 `.venv`、装依赖并下载模型：

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -DataDir <数据目录>
   ```

3. 装进 DSH 的 profile（别漏，这一步才会让 DSH 加载插件）：

   ```powershell
   dsh plugin --profile desktop add <插件目录>
   ```

4. 重启 DSH。首次启动会把自带的 `engine/config.template.json` 复制成 `~/.dsh/vector-memory/config.json`，之后读写都在这份配置上。

更细的安装与排错见 [INSTALL.md](INSTALL.md)；想让 AI 代劳看 [AGENTS-install.md](AGENTS-install.md)。

## 怎么用

装好并重启 DSH 后：

- **什么都不用做**：新会话第一轮会尝试带上检索块；可在 设置 → 向量记忆 → 状态 看「已注入」计数。
- **查以前的决定**：直接问「上次那个方案是怎么定的」，模型会先检索再回答，并给出 `文件:行号`。
- **加文档**：设置 → 向量记忆 → 项目 → 添加目录（会自动索引；自动召回只在「记忆 + 当前项目」范围内）。
- **调参**：参数页可改召回条数、阈值、超时、索引类型/大小上限、服务线程数等；端口或线程改动后需重启服务。

## 七个工具

| 工具 | 作用 |
|---|---|
| `vmemory_recall(query, k?, srcs?)` | 一站式检索：文档 + 文件卡 + 目录卡 + 会话卡片 + 归档原文，结果分区 |
| `vmemory_search(query, k?, src?, rerank?)` | 语义 + 关键词混合检索（文档源），返回带出处的片段 |
| `vmemory_expand(path, scope?)` | 读原文（毫秒级）/ 单文件重建（`scope="files"`）/ 整源升档（`scope="source"`，超体积闸会拒绝） |
| `vmemory_archive_search(query, k?)` | 归档会话里的字面检索，不依赖向量服务 |
| `vmemory_index(force?)` | 增量索引；`force` 为全量重建，仍复用向量缓存 |
| `vmemory_outline(src?)` | 知识地图：每个源有哪些主题、各自在哪个文件 |
| `vmemory_status()` | 索引、服务、归档、卡片状态 |

要彻底重编码（忽略缓存、全部重新过模型）请走 CLI：`python <引擎目录>\vsearch.py --config <配置> index --reembed`。

## 配置与数据

- 配置默认在 `~/.dsh/vector-memory/config.json`；查找顺序：环境变量 `DSH_VECTOR_MEMORY_CONFIG` / `DSH_VECTOR_MEMORY_DIR` / `DSH_VECTOR_MEMORY_DATA` → 新位置 → 老布局 `~/.dsh/skills/vector-memory/config.json` → 随包模板。
- 数据默认在 `%LOCALAPPDATA%\dsh-vector-memory`（或 `data_dir`）：索引每 1000 块约 4 MB，另有哈希缓存 `embcache.npz`；日志自动轮转；`service.token` 自动生成。
- 模型约 1.2 GB，私有 `.venv` 约 600 MB；两者可在安装时选择位置。
- 服务默认只监听 `127.0.0.1`，除 `GET /health` 外所有端点都要 `X-Vector-Token`（自动生成的 `<data_dir>/service.token`，并叠 `Host` / `Origin` / `Sec-Fetch-Site` 校验）。`service.allow_remote` 默认 `false`。完整边界见 [SECURITY.md](SECURITY.md)。

<details>
<summary>常用配置项（点开看）</summary>

| 键 | 含义 |
|---|---|
| `data_dir` | 索引、日志、token 放哪；留空用默认目录 |
| `python` | 用哪个解释器跑引擎；留空自动找 `.venv` 或 PATH |
| `models.embed` / `models.rerank` | 本地模型目录或 Hugging Face repo id |
| `sources` / `project_index` | 常驻笔记目录；跨盘项目自动登记与索引设置 |
| `recall` | 自动召回的条数、阈值、超时等 |
| `handoff` / `cards` | 会话归档、开场简报、摘要卡；`auto_archive` 新装默认 `false` |
| `service.auth` | 默认 `true`；设 `false` 会关闭 token 鉴权并打 warning，仅建议临时排障 |
| `service.allow_remote` | 默认 `false`；改成 `true` 才允许监听非回环地址（危险） |
| `service.recycle_rss_mb` | 重建后内存超过此值就重启服务回收（0 = 不重启） |

完整示例见 [config.example.json](config.example.json)。3.2.1（含 2026-12-27 bulk 热修）起，索引批量嵌入请求带 `bulk:true` 跳过按条切片、整批 encode；非 bulk 文档嵌入仍按 `service.infer_doc_slice_texts`（默认 4 条）切片，查询嵌入优先且不切片。

</details>

## 安全与隐私

运行期不联网、不上传、不碰你的文档、不要管理员、不改 PATH（安装期会下载依赖与模型）。本机 HTTP 引擎默认只监听 `127.0.0.1`；除 `GET /health` 外所有端点都要带 `X-Vector-Token`，并叠一层 `Host` / `Origin` / `Sec-Fetch-Site` 校验，网页脚本无法跨站调用 `/search` 或 `/shutdown`。`/shutdown` 会先等在途请求结束（默认 30 秒）再退；`/watch` 只认活着的宿主进程。改成局域网共享需显式打开 `service.allow_remote`。隐私默认：新装不把会话正文落盘（`handoff.auto_archive=false`）；打开后正文以明文写到 `<data_dir>/transcripts/`，只能手动清理。Windows 启动时会用 `icacls` 收紧 `service.token` 与数据目录的 ACL（`data_dir` 应指向专用目录；可用 `service.harden_acl=false` 或 `VECTOR_MEMORY_SKIP_ACL_HARDEN=1` 关闭）；失败只打 WARNING，不阻断启动。完整能力边界见 [SECURITY.md](SECURITY.md)。

## 卸载

```powershell
dsh plugin --profile desktop remove dsh-vector-memory
```

再把这几处一起清掉：插件目录（含 `.venv`，几百 MB）、数据目录 `<data_dir>`（索引、日志、token、可选的 transcripts）、`~/.dsh/vector-memory/`（用户配置），以及没用共享目录时的模型目录。**删除请自己在资源管理器里操作、走回收站**：插件不提供删除按钮，也不会替你删数据。它不写注册表、不装系统服务、不改环境变量。

<details>
<summary>版本摘要（点开看）</summary>

**3.2.1（2026-12-27 正式发布）**

- 索引完成后主动预热检索快照，仅在显式配置 `service.port` 时探测，失败不影响索引。
- 并发换代先排空在途搜索读者，再构建新代，避免旧快照与新索引叠加；查询嵌入优先，文档嵌入/重排在分片或批次间让出。
- `/snapshot/warm` 防刷与 503、内存、读者等待可观测；`/health` 键集不变；Windows ACL 收紧 `service.token` 与数据目录。
- **2026-12-27 bulk 索引热修**：索引批量嵌入请求带 `bulk:true` 跳过按条切片，恢复整批 encode；`/embed` 旧三参调用与非布尔 `bulk` 保持原行为，查询嵌入优先不变。不宣称全面性能提升。

完整历史见 [CHANGELOG.md](CHANGELOG.md)。

**3.2.0 / 3.1.0**：3.2.0 加入紧凑稀疏快照、代际一致发布与有边界的降级；3.1.0 做到缓存重建、引擎随包、服务 token 鉴权、隐私默认关闭、检索分栏与三级展开。

</details>

## 作者的话

本项目绝大部分的代码是借助 AI 辅助完成的。我深知我个人的能力有限，其中难免有漏洞和谬误，也不敢保证绝对的安全和有用。用之前请心里有数，请见谅。

本项目最初立项时，这个采用向量化模型以增强 AI Agent 的想法，也是偶然有感而发。欢迎各位借鉴想法，也欢迎懂行的大佬指点。

当然，如果本项目对你有用的话，自然是最好的；能帮到你，我也很开心。

以上。

—— 26-11-15


## 许可

MIT，见 [LICENSE](LICENSE)。本仓库不打包任何第三方代码；运行时用到的模型与 Python 依赖各自的许可证见 [NOTICE.md](NOTICE.md)（模型权重由阿里通义千问以 Apache-2.0 发布，不在本仓库内分发，具体许可以模型仓库声明为准）。
