# dsh-vector-memory

[![ci](https://github.com/Streamer-TP-Meteor/Dsh-vector/actions/workflows/ci.yml/badge.svg)](https://github.com/Streamer-TP-Meteor/Dsh-vector/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

给 [DSH](https://github.com/deepseek-ai/deepseek-harness) 的**本地语义记忆层**：把你的笔记、决策记录、项目文档变成可被任意模型直接检索的知识库。

不联网、不上传、不要 API key。检索由本机的 `Qwen3-Embedding-0.6B` 完成，全部计算在你自己的 CPU 上。

版本：插件 **3.2.1**，DSH `>=0.2.2-rc.0`（只声明下限，实测宿主 `0.3.0-rc.5`），Node `^22.19.0 || >=24.0.0`，Python 3.10+（推荐 3.12），全部依赖为 CPU 版。引擎随插件包分发，安装时**不需要**再单独装 skill 目录。

## 3.2.1（2026-12-26）：索引后主动预热、并发换代降峰、预热防刷、ACL 收紧与查询优先

基于 3.2.0 上线后现场评估的定点整改；检索算法、索引格式与 `/health` 键集不变，建议与常驻服务一起重启升级。

- **索引后主动预热**：设置页/项目路由、`vmemory_index` 工具与后台/自动索引成功后，任务内探测已运行服务并把快照预建到当前代际 `ready`，把首查 503 窗口前移；仅当配置文件显式写了 `service.port` 才探测（避免默认 8479 误触现役服务），服务未运行/模型未就绪跳过，预热失败只记日志不影响索引；等预热时取消会如实标 `cancelled`。
- **并发换代先排空在途读者**：服务端为 HTTP 搜索快照读取计数，换代构建先等在途读者读完旧快照（默认最多 2 秒，`service.snapshot_rebuild_reader_wait_sec`），再释放旧引用并分配新索引，避免旧快照与新索引叠加。
- **隔离 A/B 实测（生产索引 58,417 块只读副本 + 真实 Qwen3-Embedding-0.6B，临时目录/动态端口）**：6 路并发在途搜索时，3.2.0 峰值工作集 2682.6 MB、commit 3661.6 MB、ready 21.18 s（一条并发查询被拖到 21.38 s）；3.2.1 峰值 2195.8 MB（**-486.8 MB / -18.1%**）、commit 3173.9 MB、ready 15.46 s（等读者 578 ms），同批查询最长 0.85 s。无并发单飞重建峰值约 2.18–2.19 GB 基本持平（单线程 ready 12.81→15.16 s，n=1，原因未定位）。仅代表本机该索引规模。
- **查询嵌入优先，文档/重排协作让出**：常驻单推理 worker 用（优先级, 序号）小顶堆，查询嵌入高于文档嵌入/重排（同级 FIFO）；文档嵌入每片默认最多 4 条（`service.infer_doc_slice_texts` 1–32 可调），片间先跑已排队查询，重排每批评分前同样让出；每次让出最多 8 条或 1 秒，防止持续查询饿死普通任务。仍为同一推理线程，不新增 PyTorch 线程；外层文档/重排的 `infer_ms` 会计入嵌套查询耗时（仅诊断口径）。真实模型排队实测（n=1）：32 文档请求期间到达的查询 12.03→0.27 s；8 路文档积压时 6 条并发查询总墙钟 17.97→1.30 s、单条最长 17.61→0.94 s，积压文档全部完成。未改 2 秒召回超时/重试预算。
- **内存/峰值可复盘**：`/stats.snapshot` 新增构建时间/触发来源、构建前后与加载后 RSS、commit、`last_build_seen_peak_mb`、读者等待/剩余、`last_build_trimmed`；`/stats` 顶层新增 `peak_ws_observed_mb/at/stage`。默认不调用 `EmptyWorkingSet`（实测只换出工作集、commit 不降且构建变慢），仅保留 `service.snapshot_rebuild_trim=true` 可选；`/health` 键集与旧版严格一致。
- **预热防刷与 503 可观测**：已有构建时 `POST /snapshot/warm` 返回 `202 {started:false}` 不另起线程；有真实失败记录（count>0 或冷却 until>0 且同代际）时 30 秒内重复清冷却返回 `429 warm_rate_limited`（`service.snapshot_warm_cooldown_clear_min_sec` 可调），首次合法显式重试仍 202，自然过期后再失败也不能连续放行；旧代际冷却不阻塞新代际；成功构建后清空失败计数/冷却/失败代际标记，无失败记录的普通连续 warm 都返回 202。`/stats.snapshot` 新增 `warm_reject_count`、`cooldown_clears`、`updating_count`、`last_updating_at`、`last_updating_reason`（固定提示，不含 query/token）、`last_updating_ms`；`last_error_type` 仍只表示真实构建失败。
- **Windows ACL 收紧**：启动时用 `icacls` 收紧 `service.token` 与数据目录：去继承并授予当前用户/SYSTEM/Administrators；数据目录先收紧根，再把已有子对象 `/reset` 为只继承根的新 ACL：子对象上的全部显式 ACE（含自定义账户、显式收紧或 deny ACE）都会被替换为根继承集合，因此只应对专用数据目录使用；代码拒绝盘根与当前用户主目录，共享目录/重解析点由使用者避免。根上同时撤销 Everyone、Authenticated Users、Builtin Users、Guests、Anonymous、INTERACTIVE/NETWORK/SERVICE/LOCAL SERVICE/NETWORK SERVICE、ALL APPLICATION/RESTRICTED PACKAGES 的显式授权。不承诺撤销根上任意其他自定义账户/组的显式授权；失败打 WARNING 不阻断启动。`service.harden_acl=false` 或 `VECTOR_MEMORY_SKIP_ACL_HARDEN=1` 同时关闭 token 与数据目录收紧。源码 `.gitignore` 忽略 `service.token`（npm 包不含 `.gitignore`）。
- **测试**：修复 `vm320-engine-unit` 在插件主检出运行的自指守卫（仍拒绝测试根落在生产路径）；`vm321-regressions` 专项回归 45 条（新增 ACL 护栏、成功 warm 不误限流等）。最终开发树 `node test/run-all.mjs` **29/29 套通过**（69.7 秒）；`/health` 严格键集兼容断言通过。
- **仍待观察**：自动召回未改 2 秒超时/重试预算，模型冷加载或整机高负载时仍可能超时，需观察 `vmemory_status.recall` 的 `errors/injections`；生产 3.2.0 历史峰值 2795.3 MB 无法回放精确归因，升级后由新打点持续记录。

## 3.2.0（2026-12-25）：检索热路径更稳、预热不假完成、兜底不倒退

- **紧凑稀疏快照**：模型就绪后预建词项到文档/词频的扁平倒排，常驻服务命中缓存后不再每次遍历 Python 对象重算 BM25；指定源仍按该范围的 N/df/avgdl 重新计分，RRF 融合口径不变。
- **代际一致才发布，重试不叠内存**：索引四文件签名多次核对；不一致返回可重试的 503，不发布混代结果。发现换代的构建重试先释放上一轮快照、索引和 manifest 引用，再加载新一轮。
- **降级有边界**：构建失败按代际冷却，最多 2 路旧 BM25 回退；普通请求等待默认收紧到 1 秒。自动召回不派生 CLI；客户端收到 `index_updating` 后的重试即使超时或断连也不误回退 CLI，普通非 503 服务异常仍保留旧兜底。
- **CLI 兜底不重建快照**：一次性 CLI 查询直接用旧 BM25；60009 块隔离对照中，3.1.0 原 CLI 单次 5.76/6.72 秒，修复候选 6.02/6.76 秒（加载完整索引、固定假查询向量、实际旧 BM25），不再新增十几秒构建。
- **预热有明确完成点，磁盘换代不再假 ready**：`/stats.snapshot.state` 只有内存快照签名与当前磁盘四文件签名一致才报 `ready`；仅改索引文件 mtime、尚未搜索时立即报 `stale`（文件替换窗口为 `updating`）。`warmSnapshot` 对 stale/updating/empty 至少间隔 2 秒补发 `/snapshot/warm`，building 时不重复 POST，stale 后必须看到 `build_count` 增长才判成功；fallback/error 冷却期不反复解除冷却。真实 57,646 块副本仅 touch manifest 后 `/stats` 为 stale/build_count=1，Node 预热 15.19 秒（`build_ms=14893`）到 ready/build_count=2，紧接着首查 149 ms、5 条、`snapshot_cache="hit"`。
- **旧服务滚动升级兼容与状态工具修复**：新 JS 遇到 3.1 `/stats`（无 snapshot 字段）按 `embed` 就绪快速返回 `legacy:true`，路由/守护正常完成并记录兼容日志，不再空转 90 秒；显式重启服务后启用 3.2.0 快照。`vmemory_status` 在服务停止或旧服务时省略 `service.snapshot` 键（不再输出违反 schema 的 null），render 仍显示 n/a。
- **可观测与边界**：`/health` 原有字段不变；`/stats` 与 `vmemory_status` 的 `service.snapshot` 提供构建、命中、耗时、回退与错误类型等计数，设置页当前尚未逐项渲染这些计数。最终代码真实 57,646 块顺序 30/30：冷构建 17.36 s（embed 就绪 10.92 s、快照就绪 28.47 s）；全 30 条客户端 p50 159.76 ms / p95 216.46 ms / max 218.19 ms；全局 23 条客户端 p50 170.15 ms / p95 216.46 ms，服务端 `info.ms_server_total` p50 168 ms / p95 215 ms。两路 20 并发均 20/20（裸 HTTP p95 2682.04 ms、最长 2837.77 ms；`engine.search` p95 2663.83 ms、最长 2823.42 ms；CLI 派生 0）；预热后首查 181.7 ms、5 条、cache=hit。
- **内存如实披露（两套口径）**：最终代码同进程打点：模型就绪 1619.4 MB → `load_index` 完成 1945.9 MB → 快照构建完成 2123.6 MB → 预热完成 2113.6 MB → 10 条热查询预热后 2162.1 MB → 完整基准后 2172.3 MB、峰值 2279.9 MB、commit 3172.5 MB、`mem_reclaims=0`。3.1.0 同索引同模型同 10 条预热查询后稳态 RSS 2068.4 MB，3.2.0 同阶段 2162.1 MB，直接差 **+93.7 MB**。原字面「模型就绪→基准后」增量 +552.9 MB，**未过 ≤300 MB**；原索引加载后→基准后 +226.4 MB；预热就绪后→基准后 +58.7 MB。原索引加载成本（+326.5 MB）3.1.0 同样要付，单独列示，不当作新功能增量。
- **压力与未测边界**：60,009 块合成夹具最终代码复测冷构建 19.04 s，峰值工作集 2301.2 MB（比自设 2300 MB 目标高 1.2 MB，如实披露；距 3000 MB 回收线约 699 MB），稳态 2192.4 MB，`mem_reclaims=0`，两路 20 并发均 20/20（裸 HTTP 最长 2699.69 ms，engine.search 最长 2552.54 ms，CLI 派生 0）。可选 `rerank:true`、真实双路 BM25 回退峰值、两次重叠重建峰值仍未实测，不外推达标。


## 3.1.0（2026-12-01）：从「自己能用」补到「可以交付」

3.0.0 把检索做成了分栏 + 三级展开，这一版收的是交付面：**重建快、装得简单、服务有门禁、默认不落盘**。

| 方向 | 内容 |
|---|---|
| 全量重建提速 | `--force` 重建现在也复用内容哈希向量缓存（`embcache.npz`），内容没变的块不再过一遍模型。同一份 11,303 块的索引，重建从 **1.3–2.7 小时压到 49 秒**（复用 11,260 块，只算了 43 块新的），日常重建通常 **1–3 分钟**。真需要从零重算时用 CLI 的 `index --reembed`（彻底重编码，隐含 `--force`）。维护页的 ETA 也改成按实时块数估算，不再写死「3–4 分钟」 |
| 引擎随包 | `engine/`（检索、索引、服务、模板、依赖清单，共 6 个文件、约 280 KB）直接随 npm 包分发，装完就有引擎，**不再需要单独去拷一份 skill 目录**。配置解析按四级优先级：环境变量、`~/.dsh/vector-memory/config.json`、老的 `~/.dsh/skills/vector-memory/config.json`、随包模板；老机器继续读现役配置，不会因为换了位置就把 `data_dir` 丢掉 |
| 配置脱敏 | 引擎目录不再跟踪 `config.json`（里面有本机绝对路径），改提供 `config.example.json`；`SKILL.md` 里的路径全部占位化；打包白名单不含任何个人配置 |
| 服务鉴权 | 本地 HTTP 服务除 `GET /health` 外**所有端点都要求 `X-Vector-Token`**（token 自动生成在 `<data_dir>/service.token`，常量时间比较）。`/shutdown` 先等队列与在途请求排空（默认 30 秒）再退出；`/watch` 只认活着的宿主进程，不再是谁都能认领 |
| 隐私默认 | `handoff.auto_archive` **新装默认 `false`**：不把会话正文落盘。老配置里显式写了 `true` 的保持原样；打开时会有二次确认，明确告诉你正文会明文写到 `<data_dir>/transcripts/`、只能手动清理 |
| 检索分栏 | 命中不再混排：文档 / 文件卡 / 目录卡 / 会话卡片 / 归档全文五段各自排序、各自限额，卡片带 `[文件卡]` `[目录卡·冷项目]` 标注 |
| 三级展开 | `vmemory_expand`：① 直接读原文（本地磁盘，毫秒级）② 单文件/单目录重建 ③ 整个源升档成正文（超过体积闸会明确拒绝，不越权放行） |

升级须知：**插件与引擎服务要一起升**。新服务 + 老客户端会直接 401（显式失败，不静默降级）；只回滚服务时把 `service.auth` 设成 `false` 即可。

```
你的文档 ──▶ 切块 ──▶ 本地向量模型 ──▶ 索引（磁盘）
                                        │
用户提问 ──▶ 向量检索 + BM25 混合 ──▶ 相关片段 ──▶ 模型（自动/按需）
```

## 它解决什么

长对话里，模型的「记忆」只有上下文窗口那么大。窗口一满，早期的决定、踩过的坑、约定好的规范就丢了，模型开始凭印象编。

这个插件主要做四件事：

1. **把长期知识放在窗口外**：你的 `memory/*.md`、项目文档被切成块，用向量存起来，随时可查。
2. **每轮自动带 3 条**：会话第一句话之后，最相关的那几条会以「【向量检索 · 本机记忆】」的块随请求发出——任何模型、任何子代理都吃得到，不需要它主动调工具。
3. **需要时深挖**：模型可以调 `vmemory_search` 精确检索（约 0.2 秒），拿到带 `文件:行号` 的出处，再回原文核对。
4. **把「以前的会话」也变成可检索的**：插件可以把 DSH 的会话记录归档成 Markdown，切片成卡片进向量库；新会话开头还会带一段「上次聊到哪儿」。所以「上次那个方案」不依赖当前模型记不记得——换个模型、换台机器、跨项目跨盘，都能查回来。会话归档在 3.1.0 起默认关闭，需要时自己在设置页打开。

## 功能

| 功能 | 说明 |
|---|---|
| 语义检索 | Qwen3-Embedding-0.6B，1024 维，32K 上下文，中英日等 100+ 语言 |
| 混合排序 | BM25（字 + 双字）与向量结果用 RRF 融合，关键词与语义各补一半 |
| 可选重排 | Qwen3-Reranker-0.6B 精排，默认关闭（CPU 上一次约 6–15 秒） |
| 增量索引 | 按文件内容哈希缓存向量，只算变动的文件；改名挪目录不重算 |
| 按源重建 | 只重建某一个项目/目录，秒级完成（全量重建通常 1–3 分钟） |
| 自动召回 | 会话首轮自动注入 top-3，可设条数、相似度阈值、字数上限、超时 |
| 统一检索 | `vmemory_recall` 一次查五处：文档 / 文件卡 / 目录卡 / 会话卡片 / 归档原文，结果分区返回 |
| 会话归档 | 可选：把 `~/.dsh/sessions` 里的会话转成可读 Markdown（只留真实发言、助手正文、模型自己写的压缩摘要），增量更新。**3.1.0 起新装默认关闭**，要开会话正文才会明文落到 `<data_dir>/transcripts/` |
| 开场简报 | 新会话开头自动带「上次会话 · 本项目归档」：同项目最近 3 个会话的标题、诉求、停在哪 |
| 会话卡片 | 手工压缩过的会话生成摘要卡进向量库；跨会话检索实测 Recall@1 从 0% 提到 57% / R@3 71% |
| 按会话开关 | 输入框左侧「记忆」按钮：本会话开/关、四档检索范围、知识块与简报开关，偏好三层继承（会话 > 项目 > 全局） |
| 跨盘项目 | 会话落在哪个目录就自动登记为项目源，D 盘 E 盘 U 盘都一样 |
| 设置页 | 状态 / 检索测试 / 参数 / 项目 / 维护 五个页签，全部可视化 |
| 离线 | 装好之后不需要网络；服务只监听 `127.0.0.1` |
| 随 DSH 退出 | 看门狗盯住宿主进程，DSH 关掉约 3 秒后服务自动退出 |

## 五条检索通道

| 通道 | 内容 | 适合 |
|---|---|---|
| 文档 | `sources` 里登记的笔记/项目文档块（向量 + BM25 混合） | 「我们定过什么方案」「这模块怎么实现的」 |
| 文件卡 | 热但体积大的目录：只留标题 + 大纲，不切正文 | 项目笔记很多时先定位文件，再按需展开 |
| 目录卡 | 冷项目：只留一张目录卡 | 「那个项目里大概有什么」 |
| 会话卡片 | 历史会话的摘要卡（谁在什么时候聊了什么、结论是什么） | 「上次那个事后来怎么了」 |
| 归档原文 | 归档 Markdown 里的字面匹配（不依赖向量服务） | 记得原话/标识符，要精确出处 |

`vmemory_recall` 会把这几条通道并发跑一遍，按「文档 / 文件卡 / 目录卡 / 会话卡片 / 归档全文」分区返回；卡片命中时自动回原文件取一段原文（两阶段取文），所以命中摘要后不用再手动 grep。任何一条通道坏掉都不会让调用失败——其余照常给结果，错误单独列出。

## 安装

Windows 上四步（不需要管理员）。3.1.0 起引擎已经随包，**没有「再拷一份引擎到 skill 目录」这一步**：

1. 把发布包解压到任意目录，例如 `<插件目录>`。这个目录里应该能看到 `engine\`、`src\`、`scripts\`。
2. 在该目录跑安装脚本 —— 建私有 `.venv`、装依赖、下载模型：

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -DataDir <数据目录>
   ```

3. **把它装进 DSH 的 profile**（这一步别漏：只跑 `setup.ps1` 不会让 DSH 加载插件）：

   ```powershell
   dsh plugin --profile desktop add <插件目录>
   ```

4. 重启 DSH —— 插件只在启动时加载。**第一次启动**时插件会把自带的 `engine/config.template.json` 复制成 `~/.dsh/vector-memory/config.json`（里面没有任何个人路径），之后的配置读写都在这份上。

细节、参数、配置优先级、验收与排错见 **[INSTALL.md](INSTALL.md)**；想让 AI 代劳，给它看 **[AGENTS-install.md](AGENTS-install.md)**。

## 怎么用

装好（上面第 3、4 步做完）、重启 DSH 之后：

- **什么都不用做**——新会话的第一轮就会带上检索块。想确认：设置 → 向量记忆 → 状态 → 「已注入」计数会增长。
- **让它查以前的决定**：直接问「上次那个方案是怎么定的」，模型会先 `vmemory_search` 再答，并给出 `文件:行号`。
- **想让它看别处的文档**：设置 → 向量记忆 → 项目 → 输入目录 → 添加目录（会自动索引，且召回只在「记忆 + 当前项目」范围内）。
- **调参**：参数页可以改召回条数、相似度阈值、超时、索引的文件类型/大小上限、服务线程数等，改完即时生效（端口/线程改了需要重启服务）。

## 七个工具

| 工具 | 作用 |
|---|---|
| `vmemory_recall(query, k?, srcs?)` | **一站式检索**：文档 + 文件卡 + 目录卡 + 会话卡片 + 归档原文，约 0.7 秒，结果分区 |
| `vmemory_search(query, k?, src?, rerank?)` | 语义 + 关键词混合检索（只看文档源），返回带出处的片段 |
| `vmemory_expand(path, scope?)` | 三级展开：读原文（毫秒级）/ 单文件重建（`scope="files"`）/ 整源升档成正文（`scope="source"`，超体积闸会拒绝） |
| `vmemory_archive_search(query, k?)` | 归档会话里的字面检索（多词计分，不依赖向量服务，约 0.1 秒） |
| `vmemory_index(force?)` | 增量索引（`force` 为全量重建，仍复用向量缓存） |
| `vmemory_outline(src?)` | 知识地图：某个源里都有哪些主题、各自在哪个文件 |
| `vmemory_status()` | 索引、服务、归档、卡片的状态 |

要彻底重编码（忽略缓存、全部块重新过模型）请走 CLI：`python <引擎目录>\vsearch.py --config <配置> index --reembed`。

## 配置文件

`~/.dsh/vector-memory/config.json`（首次启动时由随包的 `engine/config.template.json` 复制生成；完整示例见 [`config.example.json`](config.example.json)）。

想放别处就按这个顺序找，先命中先用：

1. 环境变量 `DSH_VECTOR_MEMORY_CONFIG` / `DSH_VECTOR_MEMORY_DIR` / `DSH_VECTOR_MEMORY_DATA`（特殊安装与测试用）；
2. `~/.dsh/vector-memory/config.json`（新装默认位置）；
3. `~/.dsh/skills/vector-memory/config.json`（老布局，现役老机器继续读）；
4. 随包模板兜底。

最常改的几个键：

| 键 | 含义 |
|---|---|
| `data_dir` | 索引与日志放哪（留空 = `%LOCALAPPDATA%\dsh-vector-memory`） |
| `python` | 用哪个解释器跑引擎（留空 = 自动探测插件目录下的 `.venv`，再退到 PATH 上的 python） |
| `models.embed` / `models.rerank` | 模型目录，或 Hugging Face repo id（如 `Qwen/Qwen3-Embedding-0.6B`） |
| `sources` | 常驻笔记目录（`root` + `globs`/`extensions`） |
| `project_index` | 跨盘项目自动登记与索引的开关、文件类型、上限 |
| `recall` | 自动召回的开关与参数（条数/阈值/超时/是否要求模型先看上下文） |
| `handoff` | 开场简报与会话归档（`auto_archive` 新装默认 `false`、最近几个会话、字数上限、归档间隔） |
| `cards` | 归档卡片的开关、注入条数与打分门槛 |
| `service.auth` | 默认开启 token 鉴权；设 `false` 会关掉并打 warning（只建议临时排障用） |
| `service.allow_remote` | 默认 `false`；改成 `true` 才允许监听非回环地址（危险） |
| `service.recycle_rss_mb` | 重建索引后若服务内存超过这个值就重启服务回收（0 = 不重启） |

## 数据与磁盘

| 内容 | 默认位置 | 体积 |
|---|---|---|
| 索引 | `<data_dir>\index` | 每 1000 块约 4 MB；另有内容哈希缓存 `embcache.npz`（全量重建提速靠它） |
| 日志 | `<data_dir>\logs` | 自动轮转 |
| 服务 token | `<data_dir>\service.token` | 几十字节，自动生成 |
| 会话归档（可选，默认关） | `<data_dir>\transcripts`、`<data_dir>\cards` | 明文，由归档的文件数决定 |
| 模型 | `<data_dir>\models`（或你指定的目录） | 约 1.2 GB |
| 依赖 | `<插件目录>\.venv` | 约 600 MB |
| 用户配置 | `~/.dsh/vector-memory\config.json` | 几 KB |

## 性能（AMD Ryzen 9 7940HS 级 CPU 实测）

| 指标 | 数值 |
|---|---|
| 单次检索（服务常驻） | 墙钟中位 **217 ms** |
| 首次检索（冷启动） | 约 7–12 秒（加载模型） |
| 索引吞吐 | 约 0.6 秒/块（首次，全量） |
| 全量重建（复用缓存） | 11,303 块 **49 秒**（此前 1.3–2.7 小时） |
| 增量索引（无改动） | < 1 秒 |
| 单个项目按源重建 | 约 1 秒 |
| 常驻内存 | embed 约 1.6 GB；加载重排后 +4–5 GB（空闲 5 分钟自动卸载） |

## 2.1.0 / 2.0.2 起的历史账

更早的版本不再在首页展开，完整条目按时间倒序在 [CHANGELOG.md](CHANGELOG.md)：2.1.0 加了统一检索与三条通道、会话级开关；2.0.2 是外部审计逐条验证后采纳的加固。这里只留一句结论：**从 2.1.0 起，这个插件的定位从「能搜文档」变成「能回忆整套工作过程」**。

<details>
<summary>2.0.2 修了什么（外部审计逐条验证后采纳，点开看）</summary>

## 2.0.2 修了什么（外部审计逐条验证后采纳）

两份独立外部审计对着发布包挑问题，逐条回到代码验证：**为真的照改并补回归测试，验不出来的写明理由不动**。

- **设置页空白**：`/state` 的 async 结果被展开只剩两个字段（1.18.22 引入的回归），设置页五栏与版本徽章都读不到数据。已修，并加冒烟断言「六个顶层键必须都在」。
- **自定义端口失效**：检索/召回传 `null` 配置时回落到默认端口。已改为统一从配置解析（自定义 host/port/并发上限现在真的生效）。
- **取消不生效**：召回的超时预算对 HTTP 通道无效、检索超时不 abort 还会起 python 冷启动。已改为取消即断请求、降级路径不启 CLI。
- **宿主被带走**：`runCli` 在绑 `error` 监听前就提前返回，python 路径写错会崩宿主。已修。
- **索引半新半旧**：五个索引文件逐个直写，进程被杀就坏档。已改为一组 tmp + fsync + 连续 `os.replace`，并加单写者锁。
- **模型加载失败永久摆烂**：现在按 `service.load_retry_sec`（默认 120 秒）自动重试。
- **本机引擎零鉴权**：网页脚本可以跨站打 `/shutdown`、读 `/search`。已加 Host / Origin / `Sec-Fetch-Site` 三重护栏与 32MB 请求体上限。
- **发布包夹带字节码**：`__pycache__` / `*.pyc` 已排除（打包脚本走回收站清理，CI 增加打包垃圾门）。
- **模型下载脚本的供应链风险**：`scripts/download_models.py` 不再下载 `*.py`（恶意权重仓库可用 `trust_remote_code` 里的 .py 执行任意代码），并支持 `--revision` / `HF_REVISION` 钉住 commit。
- **服务被「重启风暴」卡死**：模型加载期 `/health` 返回 `embed:false`，守护任务曾把它当"挂了"反复重启，导致永远加载不完。现在「加载中只等不重启」且并发拉起合并成一次。
- **并发突发会空手而归**：20 路同时检索时，尾部请求排队超时、而该 query 归档又没有字面命中，会返回空。现在默认并发 6、闸门排队 10s、向量预算 16s，并补一次 6s 短重试 → 20/20 都有结果。
- **忙时被回收**：内存看守以前只看宿主自己发起的检索，CLI / 索引 / 另一个实例的请求它看不见，容易在忙时重启服务。现在 `/health` 上报 `last_req_age_s`，按服务自己看到的空闲时间判断。

回归规模：**13 套 359 项**，`node test/run-all.mjs` 一条命令跑完（约 2 分钟）。

</details>

## 兼容性

- 插件清单声明 `engines.dsh: ">=0.2.2-rc.0"`：**只有下限，没有上限**。新的 DSH 出来不会因此拦住你；插件会在能跑的前提下继续工作。宿主按 `includePrerelease` 语义求值，所以 alpha / beta / 稳定版都覆盖。
- 3.0.0 起版本号改成 `<插件代>.<代内批次>.<修订>`：`3` = 插件第 3 代，`2.x` 是上一个已发布代。DSH 兼容不再进版本号，以 `engines.dsh`（下限）与 `package.json` 里的 `dshCompat.verifiedOn`（实测宿主）为准。
- 同一大版本内的小修订可以直接升。**3.1.0 例外**：插件与服务必须同版本，新服务 + 老客户端会 401。

## 安全

运行期不联网、不上传、不碰你的文档、不要管理员、不改 PATH（安装期会下载依赖与模型，见下一段）。

本机 HTTP 引擎默认只监听 `127.0.0.1`，并且：除 `GET /health` 外所有端点都要带 `X-Vector-Token`（token 自动生成在 `<data_dir>/service.token`，插件自己读得到，别的程序读文件才行）；再叠一层 `Host` / `Origin` / `Sec-Fetch-Site` 校验，网页脚本无法跨站调用 `/search` 或 `/shutdown`。`/shutdown` 会先等在途请求结束（默认 30 秒）再退，`/watch` 只认活着的宿主进程。想改成局域网共享需要显式打开 `service.allow_remote`。完整的能力边界与不设防的部分写在 **[SECURITY.md](SECURITY.md)**。

隐私默认：新装不把会话正文落盘（`handoff.auto_archive=false`）。打开这项功能后，会话正文会以明文写到 `<data_dir>/transcripts/`，只能手动清理。

## 卸载

```powershell
dsh plugin --profile desktop remove dsh-vector-memory
```

再把这几处一起清掉：插件目录（含 `.venv`，几百 MB）、数据目录 `<data_dir>`（索引、日志、token、可选的 transcripts）、`~/.dsh/vector-memory/`（用户配置），以及没用共享目录时的模型目录。**删除请自己在资源管理器里操作、走回收站**：插件不提供删除按钮，也不会替你删数据。它不写注册表、不装系统服务、不改环境变量。

## 作者的话

本项目绝大部分的代码是借助 AI 辅助完成的。我深知我个人的能力有限，其中难免有漏洞和谬误，也不敢保证绝对的安全和有用。用之前请心里有数，请见谅。

本项目最初立项时，这个采用向量化模型以增强 AI Agent 的想法，也是偶然有感而发。欢迎各位借鉴想法，也欢迎懂行的大佬指点。

当然，如果本项目对你有用的话，自然是最好的；能帮到你，我也很开心。

以上。

—— 26-11-15

## 许可

MIT，见 [LICENSE](LICENSE)。本仓库不打包任何第三方代码；运行时用到的模型与 Python 依赖各自的许可证见 [NOTICE.md](NOTICE.md)（模型权重由阿里通义千问以 Apache-2.0 发布，不在本仓库内分发，具体许可以模型仓库声明为准）。
