# 变更记录

版本号规则（3.0.0 起）：`<插件代>.<代内批次>.<修订>`——`3` = 插件第 3 代（`2.x` 是上一个已发布代），中段是代内第几次交付批次，末段是批内修订；DSH 兼容不进版本号，以 `package.json` 的 `engines.dsh`（只写下限）与 `dshCompat.verifiedOn`（实测宿主）为准。开发线与发布线只保留一条，版本号单调递增。

## 3.3.0 — 2026-12-27

基线：本机 3.2.1（6066751）；最终候选提交 `da29803`（父 `a56bd4f`）。本版为独立候选，解决云端资料包实证的宿主兼容、空索引预热、文件链接越界、HTTP 健壮性与跨平台可观测问题，并同步 3.2.1 生产 bulk 索引热修；不移植 Opt 的 SWR/代际目录，不回退 3.2.1 已验收修复。2026-12-27 15:07 已在本机现役完成本地升级与真机验证：规范引擎 `783b66b`、服务 PID 10804。2026-12-27 15:24 已以 GitHub 预发布预览 `v3.3.0-pre` 发布（分支 `preview/v3.3.0-pre`，`main` 未动）；功能代码与验收提交为 `da29803`，随后仅精简了 README（候选 `58e3641`、发布提交 `3d61083`）。

### 修复
- 批量索引嵌入（同步 3.2.1 生产 bulk 热修 `136c087`）：`vindex.embed_texts(..., bulk=False)` 新增可选 `bulk`，为真时 `/embed` body 带 `bulk:true`；`build_index` 调用点传 `bulk=True`，查询 `search` 调用不传；`vecserve._embed_inline` 仅当 `kind != 'query' and not bulk` 时按 `infer_doc_slice_texts` 切片，bulk 请求整批 encode；`do_embed` 透传 `bulk` 与优先级；`/embed` 路由仅在 `body.get('bulk') is True` 时传 `bulk=True`，其余保持旧三参形状/兼容，类型校验与鉴权不变。
- 源级排除目录说明：`exclude_dirs` 为源级配置（`project_sources[].exclude_dirs`/`sources[].exclude_dirs`）；`project_index.exclude_dirs` 仅用于自动登记前 `surveyDirectory` 内容量估算，不排除已登记源。仅补模板/配置注释/README，不写成代码默认。
- 空索引终态：四件套全无时 `/snapshot/warm`、`/search` 返回 HTTP 409 `no_index/retryable:false`（固定中文说明），不建线程、不清冷却、不加载索引/模型；部分缺失仍 503 `index_updating`。客户端 `warmSnapshot` 快速失败（0/1 次 POST，无轮询/CLI 回退），`search` 遇 no_index 明确报错且不回退 CLI。`/stats.snapshot` 增 `missing_index` 与 no_index 计数/时间/固定原因；启动预热空索引一行普通日志退出；`/health` 键集不变。
- `session/event` 双参兼容：真实 `(session,event)`、旧 `{session,event}` 单对象、mock 直接事件对象三种形态；仅无 `data.error` 的 `compaction/end` 清理召回与卡片缓存。
- 文件链接边界：正文、digest 文件卡、目录卡扫描对每个候选文件 `realpath+normcase` 后须落在所属源 root 内；越界链接跳过不读不进索引/元数据，根内合法链接与既有目录链接剪枝保留。
- CLI 配置隔离：显式 `configPath` 字段 > `readConfig/writeConfig` 记住的路径 > 纯内存 cfg 的脱敏临时 JSON > 无 cfg 默认；临时文件仅含 `DEFAULTS` 顶层字段、递归剔除 token/secret/password/authorization/cookie/private key/api key 等敏感键，POSIX 0600，所有退出/超时/取消/异常路径清理。`stopServiceSync({cfg})` 同步支持。`writeConfig` 对已关联配置对象写回原路径，防止切换 `DSH_HOME` 后旧对象写错 profile。
- `DSH_HOME`：自定义位置严格隔离配置/默认数据/自动归档默认会话目录（`<DSH_HOME>/sessions`），不读真实 `~/.dsh` legacy；未设或显式等于默认 `~/.dsh` 保持旧布局（legacy 候选、`data_dir` 接续、旧默认数据目录），运行期动态读取。
- 源过滤：`src/srcs` 非法类型 ValueError/HTTP 400 固定话术、不提前加载或嵌入；支持 canonical name、唯一 id、唯一 label，歧义明确报错，未知源零命中；配置别名解析不到可按 meta 字面兜底；带首尾空格的源 name/label 同时兼容旧 meta 原始字面值且不跨源泄漏。空值 `None/''/[]/src=''` 仍不过滤（兼容保留），纯空白按未知 token；去重键 `(src,rel,line)`，跨源同 rel/line 均保留，同源同位置只留最高分。
- HTTP：非法 `Content-Length`（非数字/负数/重复冲突）400，>32 MiB 413，非法 UTF-8/JSON/顶层非对象 400，统一固定 JSON 不回显堆栈/路径；空 body 仍 `{}`。`/search`、`/embed`、`/rerank`、`/lease` 字段类型校验（`k=1e309/Infinity/NaN` 非有限数 400，不漏成 500），401/403 不变。`service.max_connections` 默认 64（1..1024）非阻塞信号量，超限短回 503 `too_many_connections/retryable:true` 并关闭、不建线程；线程结束/启动失败必释放。`/stats` 增 `active_connections/max_connections`；POSIX `SO_REUSEADDR=true`，Windows 保持 false。
- 跨平台内存：Windows psapi 字段/行为不变；Linux `/proc/self/status` VmRSS/VmHWM/VmSize→MB 1 位（VmSize 为虚拟空间近似）；macOS `ru_maxrss` 仅峰值、当前/commit 为 null；未知平台全 null；峰值新高全平台记录 `peak_ws_observed_mb/at/stage`；POSIX 无可验证 trim 时返回失败、不增 `trims`/不虚报释放。

### 测试
- 最终 `DSH_VECTOR_MEMORY_NO_EXIT_CLEANUP=1 node test/run-all.mjs`（最终提交 `da29803`）：**33/33 套通过，74085 ms**（宿主环境带 `DSH_HOME`；日志 `versions/3.3.0/reports/开发树全量测试-20261227-bulk热修-da29803.log`）。新增 bulk 回归 `vm330-bulk-regressions` 27、索引 `vm330-index-regressions` 59（含 A0b 断言 `build_index` 传 `bulk=True`）、服务 `vm330-server-regressions` 82、JS `vm330-js-regressions` 16；旧引擎 59/59、3.2.1 回归 45/45、`vm-paths-unit` 12/12。`a56bd4f` 阶段此前 32/32、105034 ms。
- 真实模型隔离实测：候选 `vecserve` + `vsearch.py index`，Qwen3-Embedding-0.6B、临时 data_dir、随机端口 3909、48 个短 md，wallMs 6541、chunks 48、dim 1024、`/stats` calls 0→2、`embed_splits` 0→0，实测后停止隔离服务；证据 `versions/3.3.0/reports/真实模型bulk索引实测-20261227.log`。
- 旧引擎探针参考去重键改 `(src,rel,line)`（零分并列 18→20、跨源 tie 保留两块）；vm321 HTTP 夹具补四个占位索引文件与真实签名；旧 paths 夹具清宿主 `DSH_HOME`。a56bd4f 阶段独立复核与候选产物校验见版本报告；da29803 增量独立复核见 `reports/独立复核-bulk热修-da29803.md` 与验收报告第 10 节（PASS 带低风险保留，无阻断/中危）。

### 已知边界
- 未做 SWR、gen/commit 代际目录、根目录多文件原子切换、无端口守卫的自动预热；不改 ACL/算法/默认超时，不宣称全面性能提升（bulk 热修仅恢复批量索引整批编码）。
- Linux/macOS 仅纯解析/模拟测试未实机；真实 DSH 宿主端到端 `compaction/end` 未启动宿主验证；Windows 实机。
- 云电脑回信核对：Opt 是 preview/v3.2.1-opt 本地分支，已撤回“系统性性能升级”口径；JS 层 `engine.js` 对非数组 `srcs` 仍 `Array.isArray(srcs)` 静默丢弃，是本版已知边界（本轮未改）；歧义 label CLI traceback 属诊断体验边界。
- 2026-12-27 15:07 已在本机现役完成本地升级（见 `deployment/20261227-local-upgrade/DEPLOYMENT.md`）；当日已以 GitHub 预发布预览 `v3.3.0-pre` 发布，`main` 未动。

## 3.2.1 — 2026-12-26

## 修复与改进

- **索引完成后主动预热检索快照**：设置页/项目索引路由、`vmemory_index` 工具、后台启动/定时/项目自动索引成功后，任务内探测已运行服务并把快照预建到当前代际 `ready`，把「索引更新后首查才触发重建、并发首查 503」的窗口前移。`readConfig()` 合并默认值前会记录原文件是否显式写了 `service.port`：缺失时即使默认端口 8479 正在运行也安全跳过，不拉起服务；模型未就绪跳过；普通预热失败只记日志不影响索引；等预热期间用户取消任务则如实标为 `cancelled`，不记为 `done`。
- **并发换代重建先排空在途读者**：服务端为 HTTP 搜索的快照读取计数；换代构建先等在途搜索读完旧快照（默认最多 2 秒，`service.snapshot_rebuild_reader_wait_sec`），再释放旧引用并分配新索引，避免旧快照被在途查询拖住、与新索引/新快照同时驻留。隔离 6 路并发 A/B（生产索引 58,417 块只读副本 + 真实 Qwen3-Embedding-0.6B）：3.2.0 峰值工作集 2682.6 MB、commit 3661.6 MB、ready 21.18 s，一条并发查询被拖到 21.38 s；3.2.1 峰值 2195.8 MB（**-486.8 MB / -18.1%**）、commit 3173.9 MB（-487.7 MB）、ready 15.46 s（先等读者 578 ms），同批并发查询最长 0.85 s。无并发单飞重建两者约 2.18–2.19 GB 基本持平（单线程 ready 12.81→15.16 s，n=1，原因未定位，不宣称更快）。
- **查询嵌入优先，文档/重排分片间协作让出**：常驻单推理 worker 改用（优先级, 序号）小顶堆：`query` 嵌入优先级 0，文档嵌入/重排等普通任务 10，同级 FIFO；文档嵌入每片默认最多 4 条（`service.infer_doc_slice_texts` 1–32 可调），片间先执行已排队查询，重排每批评分前同样让出；每次让出最多 8 条或 1 秒，防止持续查询把普通任务饿死。仍在同一个常驻推理线程内执行，不新增 PyTorch 线程；外层文档/重排的 `infer_ms` 会计入嵌套查询耗时（仅诊断口径，查询自身计时准确）。真实模型排队 A/B（n=1，平均约 294 字符文档）：单个 32 文档请求执行期间到达的查询 12.03→0.27 s；8 路文档积压时 6 条并发查询总墙钟 17.97→1.30 s、单条最长 17.61→0.94 s；积压的 8 个文档请求全部完成。未改 2 秒召回超时/重试预算。
- **构建内存/峰值打点**：`/stats.snapshot` 新增 `last_build_at`、`last_build_trigger`、构建前后与加载后 RSS、commit、`last_build_seen_peak_mb`、`last_build_reader_wait_ms`、`last_build_readers_left`、`last_build_trimmed`；`/stats` 顶层新增 `peak_ws_observed_mb/at/stage`；`/health` 键集与 3.1/3.2.0 严格一致。默认不调用 `EmptyWorkingSet` 预清（实测只换出工作集、commit 不降且构建变慢）；仅保留 `service.snapshot_rebuild_trim=true` 可选开关。
- **预热端点防刷与可观测**：`POST /snapshot/warm` 在已有构建时返回 `202 {started:false}` 不另起线程；有真实失败记录（count>0 或冷却 until>0，且同代际）时，接受 warm 会记录清除时间，30 秒内重复清除返回 `429 {code:"warm_rate_limited", retry_after_ms}`（`service.snapshot_warm_cooldown_clear_min_sec` 可调），首次合法显式重试仍 202；自然过期后再失败同样受限；旧代际冷却不阻塞新代际；成功构建后清空失败计数/冷却/失败代际标记，无失败记录的普通连续 warm 都返回 202（不误限流）。`/stats.snapshot` 新增 `warm_reject_count`、`cooldown_clears`、`updating_count`、`last_updating_at`、`last_updating_reason`（固定提示，绝不含 query/token）、`last_updating_ms`；`last_error_type` 仍只表示真实构建失败。
- **Windows ACL 收紧**：启动时用 `icacls` 收紧 `service.token` 与数据目录：去掉继承 ACE，授予当前用户/SYSTEM/Administrators；数据目录先收紧根，再让已有子对象 `/reset` 为只继承根的新 ACL：子对象上的全部显式 ACE（含自定义账户、显式收紧或 deny ACE）都会被替换为根继承集合，因此只应对专用数据目录使用；代码拒绝盘根与当前用户主目录，共享目录/重解析点由使用者避免。根上同时移除 Everyone、Authenticated Users、Builtin Users、Guests、Anonymous、INTERACTIVE/NETWORK/SERVICE/LOCAL SERVICE/NETWORK SERVICE、ALL APPLICATION/RESTRICTED PACKAGES 的显式授权。不承诺撤销根目录上任意其他自定义本地账户/组的显式授权；加固失败会打 WARNING 但不阻断启动。`service.harden_acl=false` 或 `VECTOR_MEMORY_SKIP_ACL_HARDEN=1` 会同时关闭 token 与数据目录收紧（Windows ACL 与 POSIX chmod）。插件开发树、规范引擎源目录与 dist 底稿的 `.gitignore` 包含 `service.token`（npm 发布包不含 `.gitignore`）。
- **测试**：修复 `vm320-engine-unit` 在插件主检出运行时的自指守卫（仍拒绝测试根落在生产路径，允许测试自身检出的 engine 且不写 pycache）；`vm321-regressions` 专项回归扩展到 45 条，新增 ACL 关闭开关/递归子对象/LOCAL SERVICE/盘根与主目录护栏、自然过期与成功后不误限流边角、真实 `readConfig` 显式端口闸、预热阶段取消状态、查询优先队列与协作让出断言。

## 兼容与限制

- 索引格式、检索算法与默认检索/召回参数不变；JS 与 Python 端需同版本升级后重启常驻服务才能生效。`/health` 键集保持不变，旧客户端可继续使用。
- 自动召回未改 2 秒超时/重试预算；排队导致的延迟已实测降至 0.94 秒以内，但模型冷加载本身、单条/并发推理算力本身超预算或系统整体高负载时仍可能超时，需继续观察 `vmemory_status.recall` 的 `errors/injections`。
- 生产 3.2.0 历史峰值 2795.3 MB 的精确归因无法回放（日志显示期间多次加载过重排模型）；升级后由新增峰值/构建打点字段持续记录。
- 历史隔离基准与排队基准均为本机临时副本/动态端口单轮测量（n=1），不外推到其他 CPU、索引规模或文档长度。

## 3.2.0 — 2026-12-25

## 性能与体验

- **常驻稀疏快照**：模型就绪后预建紧凑 BM25 倒排（词项→文档/tf 扁平数组），检索不再每问扫描 Python 对象重算 BM25；允许源子集仍按 N/df/avgdl 精确重算，源过滤、RRF 融合与重排口径不变。
- **代数一致才发布**：四文件（vectors/meta/tokens/manifest）签名在加载前后三次核对；不一致自动重试，仍不一致返回 HTTP 503 `index_updating`，不发布半成品或混代结果。S2 才发现换代时，先释放旧快照、索引和 manifest 引用再重试，避免两份快照叠在内存中。
- **失败有边界**：构建失败按代际冷却并允许最多 2 路旧 BM25 回退；请求侧等待默认收紧为 1 秒，不让自动召回在断连后还占着长等待线程。客户端对 503 只在预算内短退避（最多 2 次）；重试遇到超时或断连仍保持 `noCliFallback`，绝不误回退慢 CLI；普通非 503 服务异常保留原 CLI 兜底。
- **兜底不倒退**：一次性 CLI 检索直接走旧 BM25，不再为一条查询重建整份稀疏快照。60009 块同数据隔离对照：3.1.0 原 CLI 5.76/6.72 秒，修复候选 6.02/6.76 秒（query embedding 用固定假向量、加载完整索引并实际跑旧 BM25），不再新增十几秒构建。
- **预热不再假完成**：`/stats.snapshot.state` 只有内存快照签名与当前磁盘四文件签名一致才报 `ready`；仅改索引文件 mtime、尚未搜索时立即报 `stale`（文件替换窗口为 `updating`）。`warmSnapshot` 对 stale/updating/empty 至少间隔 2 秒补发 `/snapshot/warm`，building 时不重复 POST，stale 后必须看到 `build_count` 增长才判成功；fallback/error 冷却期不反复解除冷却。真实 57,646 块副本仅 touch manifest 后 `/stats` 为 stale/build_count=1，Node 预热 15.19 秒（`build_ms=14893`）到 ready/build_count=2，紧接着首查 149 ms、5 条、`snapshot_cache="hit"`。
- **旧服务滚动升级兼容与状态工具修复**：新 JS 遇到 3.1 `/stats`（无 snapshot 字段）按 `embed` 就绪快速返回 `legacy:true`，路由/守护正常完成并记录兼容日志，不再空转 90 秒；显式重启服务后启用 3.2.0 快照。`vmemory_status` 在服务停止或旧服务时省略 `service.snapshot` 键（不再输出违反 schema 的 null），render 仍显示 n/a。
- **快路径更低成本**：稠密打分无过滤直接矩阵乘，标识符命中预计算小写文本；服务内调用跳过自连 HTTP。`/stats` 与 `vmemory_status` 的 `service.snapshot` 提供构建、命中、耗时、回退与错误类型等诊断；设置页当前尚不逐项渲染这些计数，`/health` 原有字段不变。
- **驻留内存如实披露（两套口径）**：服务加载时从源头跳过 `emb/hash` 大字段，快照发布后释放旧 BM25 的原始 tokens 表。最终代码真实 57,646 块同进程打点：模型就绪 1619.4 MB → `load_index` 完成 1945.9 MB → 快照构建完成 2123.6 MB → 预热完成 2113.6 MB → 10 条热查询预热后 2162.1 MB → 完整基准后 2172.3 MB、峰值 2279.9 MB、commit 3172.5 MB、`mem_reclaims=0`。3.1.0 同索引同模型同 10 条预热查询后稳态 RSS 2068.4 MB，3.2.0 同阶段 2162.1 MB，直接差 **+93.7 MB**。原字面「模型就绪→基准后」增量 +552.9 MB，**未过 ≤300 MB**；原索引加载后→基准后 +226.4 MB；预热就绪后→基准后 +58.7 MB。原索引加载成本（+326.5 MB）3.1.0 同样要付，单独列示，不当作新功能增量。

## 质量与验证

- 引擎等价性测试覆盖 61 查询 × 7 种范围，与旧 BM25 最大绝对误差 <1e-5、RRF 与全部命中字段一致；跨 `PYTHONHASHSEED` 输出字节稳定。
- 第二轮新增 62 条确定性回归：B1 空闲端口真实 `vmemory_status.execute()` 不抛且按 schema 校验 0 违规；B2 stale/补发/冷却/真实隔离服务与等价增量换代；B3 legacy 客户端、守护与路由；家目录测试改用 `homedir()`。全量 28 套在正常环境与显式删除 `USERPROFILE` 环境均通过。
- 最终代码真实模型隔离基准：冷构建 17.36 s（embed 就绪 10.92 s、快照就绪 28.47 s）；顺序 30/30，全 30 条客户端 p50 159.76 ms / p95 216.46 ms / max 218.19 ms；全局 23 条客户端 p50 170.15 ms / p95 216.46 ms，服务端 `info.ms_server_total` p50 168 ms / p95 215 ms。20 路裸 HTTP 20/20（p95 2682.04 ms，最长 2837.77 ms），20 路 `engine.search`（`allowCli:false`）20/20（p95 2663.83 ms，最长 2823.42 ms），CLI 派生 0；预热后首查 181.7 ms、5 条、cache=hit。
- 60,009 块合成夹具最终代码复测：冷构建 19.04 s，峰值工作集 2301.2 MB（比自设 2300 MB 目标高 1.2 MB，如实披露；距 3000 MB 回收线约 699 MB），稳态 2192.4 MB，`mem_reclaims=0`，两路 20 并发均 20/20（裸 HTTP 最长 2699.69 ms，engine.search 最长 2552.54 ms，CLI 派生 0）。可选 `rerank:true`、真实双路 BM25 回退峰值、两次重叠重建峰值仍未实测，不外推达标。
- 实测仅代表本机 57,646 块索引与 16 线程 CPU 环境；其他规模以本机 `/stats` 与 `vmemory_status` 为准。

## 3.1.0 — 2026-12-01

- 全量索引提速：`--force` 重建复用 `embcache.npz`（未变内容零模型开销），新增 `--reembed` 彻底重编码；维护页按实时块数算 ETA。实测生产同规模索引 11,303 块：1.3–2.7 小时 → 49 秒（复用 11,260 块）。
- 引擎随包：`engine/` 六个文件随 npm 包分发，`scripts/sync-engine.mjs` 单向同步；配置解析四级优先级（环境变量 > 新用户目录 > 老 skill 目录 > 随包模板），老机器不丢配置。
- 配置脱敏：引擎仓库不再跟踪 `config.json`，新增 `config.example.json`；`SKILL.md` 路径占位化；打包白名单不含个人配置。
- 服务鉴权：除 `GET /health` 外所有端点要求 `X-Vector-Token`（`<data_dir>/service.token`）；`/shutdown` 先 drain 再退；`service.auth=false` 可关闭。
- 隐私默认：`auto_archive` 新装默认 false（老配置显式 true 不变）；打开时二次确认并显示已落盘体积；文档明确 transcripts 为明文、只能手动清理。
- 兼容：`engines.dsh >=0.2.2-rc.0`（宿主按 includePrerelease 求值，覆盖 alpha/beta/稳定）；本机实测 `0.2.3-alpha.2`。

## 3.0.0 — 2026-11-28

**stage4 一代**：从"三个工具 + 文档向量"升级为"统一检索入口 + 分区渲染 + 三级展开 + 可靠服务"。

- **检索分栏**：命中按 文档 / 文件卡 / 目录卡 / 会话卡 / 归档 五段渲染，各段有配额与去重；文件卡与目录卡带展开提示（`vmemory_expand`）。
- **展开三级**：① 读原文（JS 直读，毫秒级，≤200 KB / 800 行）② 单文件重建（引擎 `index --files`）③ 整源升档（`catalog` → `full`，3000 块体积闸、可取消、失败回滚）。
- **目录卡源**：工作区根目录可登记为目录卡源（4 块卡，含文件清单与统计）；根目录召回以并集固定源，作用域覆盖与「仅本项目」解析修正。
- **服务可靠性**：嵌入按 8192 token 预算拆批（单请求 296.7s → 7.8s）、断连/超时重试（1/2/4/8s）、索引期 lease 续租 + `--no-watch`、journal 每批 fsync、RSS 护栏；watch-pid 不再随任意宿主退出而杀服务，改为「跟随明确启动者 + 空闲优雅退出」。
- **索引提速**：只枚举指定源（`--only` 不再全库扫描）、不跟随 junction、单文件重建 3.2s。
- **打包卫生**：`package.json.files` 收紧，npm 包 **72 文件 / 44 个 `.bak` → 28 文件 / 0 个 `.bak`**；备份与探针移出仓库。

兼容：`engines.dsh >=0.2.2-rc.0`（只写下限），实测宿主 `0.2.3-alpha.2`。

## 2.1.0 — 2026-11-20

### 本版新增（从 2.0.0 到 2.1.0 的全部变化）

这版跨度较大：从"三个工具 + 文档向量"变成"**一个统一检索入口 + 三条通道 + 会话级开关**"。

**统一检索**

- 新增工具 `vmemory_recall`：一次调用同时查三条通道——**文档/记忆**（向量）、**会话卡片**（历史对话的摘要卡）、**归档原文**（字面精确匹配），结果按分区呈现，并标出 `path:line` 与相似度。
- 排序策略经过评测：混排、轮转都把会话挤掉（R@3 从 88% 掉到 60%、R@1 只剩 4%），最终改为**分区各自给结果**——命中率 96%、R@1 56%、R@3 80%。
- 老工具保留：`vmemory_search`（只要文档）、`vmemory_archive_search`（只要历史对话字面）、`vmemory_index`、`vmemory_status`。

**会话历史可检索**

- **会话归档**：把 DSH 的会话记录（`*.jsonl.zstd`）物化成可 grep 的 Markdown，只保留真实发言、回答正文与模型亲笔压缩摘要；增量更新（按 size + mtime），随插件自动维护（启动 60 秒后跑一次，之后每 120 分钟）。
- **开场简报**：新会话自动注入「【上次会话 · 本项目归档】」——按**最后活动时间**取同项目最近 3 个根会话，各一行（标题 / 诉求 / 未完成或停在哪）。
- **会话卡片**：把压缩摘要切成卡片，落地成 `cards` 源进向量库，于是"以前那个会话聊过什么"可以语义检索而不只是字面 grep。

**会话 / 项目级开关**

- 输入框左侧出现「记忆」胶囊：总开关（本会话是否检索并注入）、四档检索范围（自动=本项目+记忆 / 仅记忆 / 仅本项目 / 全部来源）、知识源清单与知识地图开关、开场简报开关、本项目是否参与索引；还能「保存为项目默认」或「跟随项目默认」。
- 偏好存 `session-prefs.json`（会话 400 条 / 项目 200 条自动裁剪），解析优先级：**会话 > 项目 > 全局配置**。
- 新接口：`GET /session`、`POST /session/set`、`/project/set`、`/project/index-set`、`GET /archive`、`POST /archive/run`、`GET /cards`。

**稳定性**

- **并发闸门**：默认 6 路并发（`service.max_concurrent`），20 路突发也都有结果；排队超预算时降级到归档通道而不是整体失败。
- **内存看守**：RSS 超过 `service.recycle_rss_mb`（默认 3000MB）且**服务自己**空闲满 `service.recycle_idle_min`（默认 10 分钟）才重启回收——不再因为"宿主看不见别的客户端"而在忙时重启动。
- **重启风暴修复**：模型加载期 `/health` 返回 `embed:false`，旧版守护把它当"挂了"反复重启导致永远加载不完；现在"加载中只等不重启"且并发拉起合并成一次。
- 检索超时真的 abort（不留孤儿 python 进程）；`runCli` spawn 后立刻挂 `error` 兜底（python 路径写错不再崩宿主）；`vmemory_index` 走任务队列单飞。

**安全**

- 本机引擎加三重护栏：Host（防 DNS rebinding）、Origin（拒外站与 `null` 不透明来源）、`Sec-Fetch-Site: cross-site`；请求体上限 32MB；`/shutdown` 不再能被网页跨站触发。
- 索引落盘改原子写（一组 tmp + fsync + 连续 `os.replace`）+ 单写者锁，进程被杀不会留下半新半旧的索引。
- embed/rerank 加载失败按 `service.load_retry_sec`（默认 120s）自动重试。
- 模型下载脚本不再下载 `*.py`（防 `trust_remote_code` 执行任意代码），支持 `--revision` / `HF_REVISION` 钉住 commit。

**打包与工程**

- 一份源码两种场景：`src/paths.js` 统一解析引擎目录、配置路径、数据目录、python 候选；开发机与发布包用同一份代码，不再手工"消毒"。
- **零运行时依赖**，npm 包 37 文件 / packed 约 152 KB。
- **13 套 359 项测试**（`node test/run-all.mjs`，约 2.5 分钟），含引擎护栏、并发、原子写、会话偏好、卡片、统一检索的单元与集成测试。
- CI 增加两道门：个人路径扫描（覆盖转义双反斜杠与未跟踪文件）、打包垃圾门（`*.pyc` / `__pycache__` 一律拒绝）。

## 2.0.2 — 2026-11-20
### 稳定性与安全加固（来源：两份独立外部审计，逐条回到代码验证后采纳）

**宿主侧**
- `/state` 展开 async 结果导致设置页五栏为空的回归已修（`await state()` 后再展开），并补冒烟断言「六个顶层键必须都在」。
- 检索/召回传 `null` 配置时不再回落到默认端口：`engine.resolveConfig()` 统一取配置（自定义 host/port/并发上限现在真的生效）。
- 召回的超时预算对 HTTP 通道生效；`httpJson` 接受并转发 `signal`，取消即断请求。
- 统一检索的向量通道超时会真的 abort（不再把请求丢在后台），且降级路径设 `allowCli: false`，不会为此起 python 冷启动。
- `runCli` 在 spawn 之后立刻挂兜底 `error` 监听：python 路径写错不再把宿主带走。
- `vmemory_index` 改走 jobs 单飞队列并等待 `done`，并发调用返回「已有任务在运行：…」。
- 设置页文案去掉个人路径痕迹。

**引擎侧**
- 索引落盘改为原子写：五个文件先写 tmp 并 fsync，再连续 `os.replace`，配合 `index_lock` 单写者锁——进程被杀不会留下半新半旧的索引。
- embed/rerank 加载失败按 `service.load_retry_sec`（默认 120s）允许重试，不再需要重启进程。
- HTTP 护栏：Host（防 DNS rebinding）、Origin（拒外站与 `null` 不透明来源）、`Sec-Fetch-Site: cross-site` 三重检查；请求体上限 32MB；`/shutdown` 不再能被网页跨站触发。
- 单块硬上限 `chunk.hard_max_chars`（默认 8000）兜底，防止极端超长行一次 embed 打爆内存。
- 并发与回收的尾巴：默认并发 4 → 6、闸门排队预算 9s → 10s、向量预算 12s → 16s；`retrieve` 在「向量失败且归档为空」时补一次 6s 短重试（20 路突发不再出现空结果）。
- 内存回收的空闲判定改看服务自报的 `last_req_age_s`（`/health` 新增），不再因为「宿主看不见 CLI / 索引 / 另一个实例的请求」而在忙时误重启。

**打包与 CI**
- 发布包不再包含 `__pycache__` / `*.pyc`（`sync-dist --clean` 走回收站清理，`files` 与 `.npmignore` 双双排除，CI 增加打包垃圾门）。
- 个人路径扫描修正：允许 1~2 个路径分隔符（源码里转义后的 `D:\\...` 以前扫不到），并覆盖未跟踪文件与产物树。
- 新增两套单元测试：宿主侧 21 项（假 HTTP 服务验证配置解析/取消传播/超时/单飞），引擎侧 30 项（护栏判定、原子写、单写者锁、硬上限、重试 TTL）。

**测试总览**：13 套 359 项，`node test/run-all.mjs` 一条命令跑完（约 2 分钟）。

## 2.0.1 — 2026-11-19

从本机自用的 1.16.22 一路做到 1.22.22 的能力，一次性并入发布版。核心变化：**插件自己维护"历史会话"这条检索通道**，不再依赖外部脚本；检索从一个工具变成三条通道的统一入口；任何一条通道坏掉都不会让工具调用失败。

**检索（重点）**

- 新增 `vmemory_recall`：一次调用同时查三处——策展文档（memory / 项目笔记）、会话卡片（历史对话的摘要卡）、归档原文（字面精确匹配）。结果按 `文档 / 会话卡片 / 归档原文` 分区返回，卡片命中会自动带回原文片段（两阶段取文：先摘要定位，再回原文件取段落），不用再手动 grep。
- 新增 `vmemory_archive_search`：对归档下来的历史会话做多词字面检索（不依赖向量服务），适合精确短语。
- 召回按会话范围过滤（`auto / all / memory / project` 四档）：实测把范围收窄到"本机记忆 + 当前项目"后，文档命中 Recall@1 从 70% 提到 80%，平均延迟 482ms → 202ms。`project` 档在该项目还没有已索引文档时**跳过检索**，不会悄悄回落到全库。
- 会话卡片进向量库：归档摘要按压缩范围切成卡片，单独登记成 `cards` 源。跨会话检索实测从 0% 提到 Recall@1 57% / R@3 71%（对照：不含卡片的文档库 0%）。

**插件自己归档会话**

- 新增内置归档器（`src/archive.js`）：启动 60 秒后跑一次、之后每 120 分钟增量跑一次，把 `~/.dsh/sessions` 里的会话（zstd 压缩的 JSONL）转成可读 Markdown（只留真实用户发言、助手正文、模型自己写的压缩摘要、目标状态），输出到数据目录的 `transcripts/`，带 manifest 与增量跳过。首次 514 个会话 / 12 MB，全量 8 秒内。
- 新增开场简报：新会话开头自动带一段「上次会话 · 本项目归档」——同项目最近 3 个根会话的标题、诉求、停在哪，约 460 字。按"最后活动时间"排序，不是按创建时间（跨多天用的大会话不会被新会话挤掉）。
- 新增归档卡片：手工压缩过的会话会额外生成摘要卡，向量检索命中后注入一条（字面打分 + 阈值，全库 <10ms，零内存）。

**按会话 / 按项目开关（界面在对话里）**

- 输入框左侧新增「记忆」胶囊按钮：一眼看出本会话开没开（绿 / 黄 / 红点），点开可分别控制「自动检索并注入记忆块」「检索范围」「注入知识源清单与知识地图」「开场简报」，并显示本会话实际生效的来源与"这个开关是从哪一层继承来的"。
- 偏好三层继承：会话 > 项目 > 全局参数，存在数据目录旁的 `session-prefs.json`；可「保存为项目默认」或一键「跟随项目默认」。关掉后下一轮请求里就不再出现检索块与知识块，别的会话不受影响。

**稳定性**

- 三条通道各自 try/catch：向量服务挂了 / 超时 / 数据目录不存在 / config.json 损坏，`vmemory_recall` 仍会用归档通道给结果；模型拿到的是一句可读的错误，而不是抛异常。
- 向量通道有 12s 总预算，超时只降级不挂死；`vmemory_search` / `vmemory_recall` 失败返回 `{ok:false, error}`，渲染成「检索没成功：…」。
- 27 项稳定性测试：引擎不可用 15ms 抛可读错误、通道挂死 2.2s 降级、垃圾输入（空 / emoji / 5000 字 / SQL 注入样式 / null）不崩、5 路并发 2.6s 全成功、连续 12 次检索 p50 528ms / p95 589ms、服务内存 +52MB 不泄漏。
- 重建索引后若常驻服务内存超过阈值（默认 3000MB）自动重启服务回收（`service.recycle_rss_mb`）。实测全量重建时服务会涨到 9.7GB，重建结束后回收。

**可移植（不再维护两份代码）**

- 新增 `src/paths.js`：插件目录、引擎目录、配置路径、数据目录、虚拟环境 python 全部按"插件自身位置 + 环境变量 + config.json"推导。开发机与分发版现在是**同一份源码**，具体路径只存在 `config.json` 里。
- 默认值改为中性：`python: ""`（运行时探测）、`data_dir: ""`（Windows 落 `%LOCALAPPDATA%\dsh-vector-memory`）、`sources: []`、模型可用 Hugging Face 仓库 id。
- 项目目录黑名单改为动态推导（系统目录 + 当前数据目录/引擎目录/插件目录），不再写死用户名与盘符。
- 引擎补齐：本机引擎的 loopback 护栏（`service.host` 非回环且未显式 `allow_remote` 时拒绝启动）已合并回同一份 `vecserve.py`；同时带上代码块切分、docx、PDF、知识地图等更新。

**其它**

- 版本号回到规则本身：`<系列>.<插件迭代>.<DSH 代际>`，本版最后一位 22 对应 DSH 0.2.2。
- 测试：10 套冒烟共 **271 项**（会话/归档/装配/浮层/工具/归档检索/卡片/统一检索/检索单元/稳定性）全过；`node --check` 与 `py_compile` 全过。

## 2.0.0 — 2026-11-15

首个可分发的版本。相对此前本机自用版本的改动，全部围绕「换台机器也能装起来」：

**可移植**

- 安装路径不再写死：引擎、虚拟环境、配置、数据目录、模型位置全部按插件自身位置与 `config.json` 推导。
- 首次启动自动生成默认配置（`engine/config.json`）；数据目录默认落在 `%LOCALAPPDATA%\dsh-vector-memory`。
- 模型可以填 Hugging Face 仓库 id（`Qwen/Qwen3-Embedding-0.6B`），首次使用时自动下载；也可以指向本地目录离线使用。
- 新增 Windows 安装脚本 `scripts/setup.ps1`（免管理员、不改 PATH、私有 venv、torch 走 CPU 轮子）。
- 新增 `scripts/download_models.py`、`config.example.json`、`INSTALL.md`、`AGENTS-install.md`（给 AI 代理看的安装说明）。
- 项目目录黑名单改为按当前机器的用户目录/系统目录动态推导，不再写死某台机器的路径。
- 服务端新增回环护栏：`service.host` 不是回环地址且 `service.allow_remote` 未显式开启时拒绝启动。

**文档与许可**

- README 重写为面向使用者的介绍；新增 SECURITY.md（能力边界与不设防的部分）；MIT LICENSE。

**继承自 1.8.22 及更早**

- 本地 Qwen3-Embedding-0.6B + BM25 混合检索（RRF 融合），可选 Qwen3-Reranker 重排。
- 增量索引、按源重建、跨盘项目自动登记、按项目隔离召回。
- 每轮自动召回 top-3（可在设置页关闭）。
- 设置页五个页签：状态 / 检索测试 / 参数 / 项目 / 维护。
- 服务随 DSH 退出、重排模型空闲卸载、启动失败自动重试。
- 认证通道 + 只读兼容通道、回环 Host 校验、错误码规范与不泄露堆栈。

## 1.8.22 — 2026-11-12

外部代码审查落地：单一路由表（声明与分发同源）、legacy 通道归一化并改只读、回环 Host 校验、
错误码规范化、`config/reset` 保留项目源、按源重建索引（单个项目 1 秒级）、修复自动召回的
静默失效（`result is not defined` 被 catch 吞掉）、修复 spawn 无 error 监听可致宿主退出。

## 1.7.22 — 2026-11-12

版本号方案定稿：三段分别为「系列 / 插件迭代 / DSH 代际」；兼容声明改为只写下限
（`engines.dsh: ">=0.2.2-rc.0"`），新的 DSH 不会因为声明被拦住。

## 0.2.x — 2026-11-10 至 11-12

自动召回 MVP（0.2.3）、命名统一为「向量检索」（0.2.4）、跨盘项目源（0.2.5）、
DSH 0.2.2-rc.2 适配与检索提速（0.2.6，检索墙钟 489ms → 217ms）、审计加固（0.2.7）。