---
name: vector-memory
description: >
  本地向量记忆检索。当需要回忆"以前定过什么方案/踩过什么坑/用户偏好/项目进度"，
  或用户问"我们之前是不是…""上次那个…""记忆里怎么说"时使用：用 Qwen3-Embedding-0.6B
  + BM25 混合检索 <workspace>\memory 与 harness-project 的笔记，再用 Qwen3-Reranker-0.6B 重排（可选），
  返回带出处的原文片段。比 grep 更懂意思，比整篇读 decisions.md 更省上下文。
---

> 文档里的 <...> 是占位符（引擎目录 / 数据目录 / 工作区 / venv 等），本机实际路径见 config.json 与插件设置页；config.json 不进版本库。

# 本地向量记忆（vector-memory）

本机常驻一个本地向量服务（127.0.0.1:8479，Qwen3-Embedding-0.6B，1024 维，纯 CPU），
索引 `<workspace>\memory\*.md`、`<workspace>\harness-project\**\*.md`，以及**插件 0.2.5 起自动登记的跨盘项目目录**
（会话开在哪个盘的项目里，就把那个项目当源索引，文件类型默认 .md/.mdx/.txt/.rst，跳过 node_modules/.git/dist 等）。
检索流程：BM25（字词）+ 向量 → RRF 融合（默认到此为止，约 0.15s）；要更准可加 `--rerank`，
走 Qwen3-Reranker-0.6B 交叉重排（CPU 上每次 6–15s，故默认关闭）。

> **插件 0.2.3 起有自动向量检索（自动召回）**：每回合第一步，插件会自动用本轮提问检索 top-3 记忆，以
> 「【向量检索 · 本机记忆】」块放进本次请求（不进会话记录、失败静默跳过）。
> 看到它时当背景提示用，引用事实前按 `path:line` 读原文核对；参数在 **设置 → 向量记忆 → 参数 → 自动召回**。
> 本技能的手动检索仍然有用：自动召回只覆盖"本轮提问"，主动查证/查重时还是调 `vmemory_search`。

## 怎么用

在 Bash 里跑（python 只用这个，别用系统 `python`）：

```bash
python <engine-dir>/vsearch.py search "上次说的向量化方案是什么"
```

> 0.2.6 起插件内检索直接走常驻服务 `POST /search`（不再每次 spawn python），墙钟约 0.2s；
> 命令行 `vsearch.py search` 仍然可用（自己按需启动进程，约 0.4s），两者结果来自同一套 `vindex.search`。

常用参数：

| 参数 | 作用 |
|---|---|
| `-k 8` | 返回条数（默认 5） |
| `--rerank` | 加一遍 Qwen3-Reranker 交叉重排（更准，但慢 6–15s/次；默认关闭） |
| `--src memory` | 只搜一个源（memory / harness-project / `proj-<盘-目录名>` 项目源） |
| `--srcs memory,proj-d-foo` | 只搜这几个源（多个用逗号；项目会话里限定检索范围时用） |
| `--json` | 机器可读输出 |

输出每条包含：分数、出处（`memory/decisions.md#12` 形式）、片段摘要。**引用前按出处去读原文确认**，别直接拿片段当结论。

## 跨盘项目

- 会话目录只要是实际的代码/文档目录，插件会**自动登记**成项目源并在后台增量索引；召回作用域自动限定为「memory + 当前项目」。
- 手动加/删项目：**设置 → 向量记忆 → 项目**（粘任意路径即可，`E:\work\foo` 也行）。
- 命令行看源与块数：`vsearch.py status` 或 `search ... --json` 的 `src` 字段；`proj-` 前缀的就是项目源。
- 索引范围有上限（单源 200 文件 / 单文件 512KB，可在参数页调），不会因为打开大仓库就卡死。

## 什么时候值得用

- 开工前回忆"这件事以前怎么定的"（省去 grep + 读大文件）。
- 用户提到"上次/之前/我们说过"但你不确定具体位置。
- 写 memory 前查重，避免重复记录同一决策。
- 不确定用户偏好/项目阶段时，先搜再问。

不需要用的场景：已知文件路径的直接 `read`；一次性简单事实；用户刚说过的话。

## 维护

```bash
# 增量更新索引（memory 改动后跑；只重算改过的文件，通常 <10s）
python <engine-dir>/vsearch.py index

# 看索引与服务状态
python <engine-dir>/vsearch.py status

# 服务启停（一般不用管：第一次检索会自动拉起）
python <engine-dir>/vsearch.py serve --start
python <engine-dir>/vsearch.py serve --stop
```

- 服务空闲时约占 2.5GB 内存（若用过 `--rerank` 会加载重排模型，涨到约 5–6GB）；不想要可 `serve --stop`，下次检索自动重启（约 8s）。
- 配置在 `config.json`（模型路径、数据目录 `<data_dir>`、检索参数）。

## 可视化设置页（插件 0.2.0 起）

DSH → **设置 → 向量记忆**：状态（服务/索引/模型/磁盘/事件）、检索测试（页面里直接搜）、参数（检索/索引/服务，带范围校验与恢复默认）、维护（增量索引/全量重建/预热/重启/停止、任务日志、文件位置）。
日常看状态、调参数优先用页面；上面的命令行只作备用或排障用。插件源码 `<plugin-dir>`（改完需重启 DSH 生效）。

- 索引数据在 `<data_dir>\index\`（vectors.npy / meta.jsonl / tokens.json / manifest.json / embcache.npz）。

## 注意

- 服务监听 127.0.0.1，仅本机；不联网、不上传任何内容。
- 模型和索引都在 D 盘，C 盘不增长。
- Qwen3 的 query 需要指令前缀，已在配置里统一处理；**不要**自己再手写 `Instruct:` 前缀，会重复。

## 静默运行与内存（0.2.1 起）

- 服务在后台静默运行，不弹控制台窗口。
- 常驻内存约 1.6GB（嵌入模型）；勾选重排后临时 +4–5GB，空闲 5 分钟自动卸载。
- 浏览器查看：设置 → 向量记忆 → 「在浏览器打开」。

## 代码文件（1.10.22 起）

代码不做语义切块，只抽**顶层符号**：`def`/`class`（Python）、`function`/`class`/`const ... =>`（JS/TS）、
`class/interface/enum`（C#，含 namespace 内的缩进类型）、`func`/`class_name`（GDScript）、`function`（Lua）。
每个符号一块，带上方注释与签名后 4 行；注释里的示例代码不会被当成真符号。

问「XX 在哪定义的」时，**直接用符号名搜**往往比语义检索准，因为块里含 `路径 · 语言 · 符号名`。
默认每个代码文件最多 20 个符号（`project_index.max_symbols_per_file`，5–50）。

要索引某个代码目录：项目源登记时扩展名里带上对应后缀即可，例如

```powershell
# 只重建这一个源，秒级完成
python vsearch.py --config <config> index --only proj-xxxx
```


## 改参数之前先量一次（1.11.22 起）

用户问「要不要把召回条数调大 / 阈值调松」这类问题时，**不要凭感觉给建议**，先用 vals/ 里那套：
题库 50 题（44 正题 + 6 无答案题），能出 R@1、MRR、无答案误报率、延迟、字符成本。

`powershell
\python = \"\<venv-dir>\Scripts\python.exe\"   # 或用你机器上的 python
cd \"\<engine-dir>\evals\"

& \python run_eval.py --tag base                     # 现在多少分
& \python sweep.py --grid \"recall.min_cos=0.35,0.45,0.55\" --tag rsi1   # 只测量，不写配置
# 读 proposals\<时间>-rsi1\report.md；有 candidate 才谈\"改\"
& \python apply_config.py --proposal proposals\<时间>-rsi1\report.json --slug <候选> --yes
`

三条纪律：①机器不写线上配置，pply_config.py --yes 是唯一写入者（写前备份、写后回读）；
②
et < 3 一律算「测不出来」，不要说成改进；③改题库要单独记账，
un_eval.py --verify 报 0 bad anchor 才算健康。

线上真实分布看设置页 状态 → 向量检索（自动召回） 的「检索到 / 未检索到 / 只有弱相关」三个计数。

**符号名加成（1.12.22 起）**：查询里带标识符（如 `chunk_code`、`GameMode`）时，字面命中块的分数会被抬高，
所以问「XX 在哪定义/实现」直接写符号名最有效，不必改写成自然语言。想关掉：`search.ident_boost = 0`。

## 知识地图（1.13.22 起）

不知道知识库里有什么，就不会去查。所以除了检索，还能先看结构：

```bash
python <技能目录>/vsearch.py outline            # 所有源：目录簇 + 主题（带 path:line）
python <技能目录>/vsearch.py outline --src memory --per-src 8
python <技能目录>/vsearch.py outline --json     # 给脚本用
```

- 主题来自「文件标题 / 行首粗体小标题 / 代码符号名」，**不经模型**，可回原文核对。
- 常驻上下文里已有一条 `vector-outline`（≤700 字符摘要），模型不用主动调也能看到大致结构；
  需要展开某个源时再用 `vmemory_outline`。
- 设置 → 向量记忆 → 参数 → 「知识地图（结构派生）」可关；「每个源列几个主题」控制注入长度。

## PDF 与日期（1.14.22 起）

- 索引支持 `.pdf`：`pypdf` 抽文本，页号=行号，标题「第 N 页」；空密码加密的 PDF 会自动解密。
  扫描件（无文本层）产出 0 块属正常。PDF 有独立大小上限 `project_index.max_pdf_kb`（默认 8MB）。
- 检索结果每条带日期（正文 `YYYY-MM-DD` 优先，否则文件 mtime）；超过 `recall.stale_days`
  （默认 180）在召回块里标「较早」。看到「较早」应先确认有没有更新的决定。

## 长条目细切（实验，默认关）

配置里 `chunk.split_long` 打开后，超长块会按 `chunk.split_chars`（700）细切，子块存父块全文，
检索命中后展示父块、按 `(rel,line)` 去重。50 题 A/B：R@1 52.3→54.5、R@3 65.9→70.5、path1 59.1→68.2，
延迟几乎不变，但只差 1–4 题、证据不足，所以默认关闭。改完要重建索引才生效（`index --force`）。
