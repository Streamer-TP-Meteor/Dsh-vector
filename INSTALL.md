# 安装指南（Windows）

两种装法，选一种即可。两者都不需要管理员权限，不会改 PATH，不会动系统里别的程序。

- **A. 让 AI 帮你装**（推荐给不想敲命令的人）：把压缩包解压后，对 DSH 里任意一个会话说「按 `AGENTS-install.md` 把 `dsh-vector-memory` 装上」，它会按步骤做并逐项验证。
- **B. 自己装**：按下面的命令逐条执行。

> 3.1.0 起**引擎随包分发**：解压出来的目录里已经带着 `engine\`（检索、索引、服务、配置模板、依赖清单）。老版本那种「再把引擎拷一份到 `~/.dsh/skills/vector-memory`」的步骤**不再需要**；老机器上已有的那份配置仍会被继续读取（见第 4 节）。

---

## 0. 准备

| 需要 | 说明 |
|---|---|
| Windows 10/11 | 本插件只提供 Windows 安装脚本 |
| Python 3.10+ | <https://www.python.org/downloads/>，安装时勾选 "Add python.exe to PATH" |
| DSH 0.2.2-rc.0 或更新 | 更老的版本不保证可用（插件里 `engines.dsh` 声明了下限，且只写下限） |
| 磁盘 ≈ 2 GB | 依赖 ~600 MB + 模型 ~1.2 GB + 索引（看你索引多少文件） |
| 网络 | 首次装依赖、首次下载模型需要；之后完全离线可用 |

下载模型走 Hugging Face 官方仓库：`Qwen/Qwen3-Embedding-0.6B`、`Qwen/Qwen3-Reranker-0.6B`（Apache-2.0）。国内网络可用 `-Mirror https://hf-mirror.com`。

## 1. 解压

解压到一个**不会被误删、路径里有没有空格都行**的目录，例如 `<插件目录>`。解压完应该能看到 `engine\`、`src\`、`scripts\`、`package.json` 在同级。

## 2. 跑安装脚本

在解压出的目录里打开 PowerShell（不用管理员），执行：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -DataDir <数据目录> -ModelsDir <模型目录>
```

常用参数：

| 参数 | 作用 |
|---|---|
| `-DataDir <路径>` | 索引和日志放在哪（默认 `%LOCALAPPDATA%\dsh-vector-memory`） |
| `-ModelsDir <路径>` | 模型放在哪（默认 `<DataDir>\models`）；`-SkipModels` 表示先不下，首次使用时自动下 |
| `-Sources <路径1>,<路径2>` | 顺带登记几个「常驻笔记目录」，插件会索引里面的 `.md`/`.txt` |
| `-Mirror <url>` | 下载镜像，默认 `https://hf-mirror.com`；要直连官方就传 `-Mirror ""` |
| `-SkipInstall` | 不装依赖（你已经有一个装好依赖的 Python 时用） |
| `-Force` | 覆盖已有的 `engine\config.json` |

脚本会做这几件事，每一步都会打印结果：

1. 找到 Python 并确认 ≥ 3.10；
2. 在插件目录里建 `.venv`（私有虚拟环境，不污染全局）；
3. 装依赖（torch 走 CPU 轮子，不拉 CUDA 版本）；
4. 建数据目录；
5. 下模型（可选，默认下载 embedding + rerank 两个，约 1.2 GB）；
6. 写一份 `engine\config.json` 作为「安装机快照」（只当引擎 CLI 直接跑时用；**插件真正读写的是第 4 节那份**）；
7. 自检：打印索引与服务的状态。

> 第一次装依赖 + 下模型大约 5–15 分钟，取决于网速。中途关掉也可以重跑，脚本是幂等的。

## 3. 装进 DSH

```powershell
# 把插件装到名为 desktop 的 profile（默认桌面版就是它）
"<DSH 安装目录>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add "<插件目录>"
```

其中 `<DSH 安装目录>` 换成你自己的 DSH 安装目录；如果 `dsh` 已经在 PATH 里，直接 `dsh plugin --profile desktop add "<插件目录>"`。

装完确认 `~/.dsh/profiles/desktop/package.json` 里：

- `dependencies` 出现 `"dsh-vector-memory": "link:..."`；
- `dsh.profile.bundles` 数组里出现 `"dsh-vector-memory"`。

然后**重启一次 DSH**（关掉应用再打开）。插件在启动后会预热本地服务，并按 `index.startup_delay_sec`（默认 10 秒）之后排一次增量索引。

## 4. 配置：在哪、谁优先

插件第一次启动时，会把随包的 `engine\config.template.json` **复制成 `~/.dsh/vector-memory/config.json`**。这份模板里没有任何个人绝对路径：`python`、`data_dir` 留空表示自动探测，模型写的是 Hugging Face 仓库 id。

之后配置文件按这个顺序找，**先命中先用**：

| 优先级 | 位置 | 说明 |
|---|---|---|
| 1 | 环境变量 `DSH_VECTOR_MEMORY_CONFIG`（另有 `DSH_VECTOR_MEMORY_DIR`、`DSH_VECTOR_MEMORY_DATA`） | 特殊安装与测试用，平时不用设 |
| 2 | `~/.dsh/vector-memory/config.json` | **新装默认位置**，设置页改参数也写这里 |
| 3 | `~/.dsh/skills/vector-memory/config.json` | 老布局：从旧版升级上来的机器继续读它，不会丢配置 |
| 4 | `engine\config.json` | 手放一份就生效；正常情况不存在（`setup.ps1` 写的那份只是快照） |

从老布局升级时，插件会继续读老配置，并把 `data_dir` 接住；想彻底搬到新位置，把老那份 `config.json` 手工复制到 `~/.dsh/vector-memory/config.json` 即可（复制前先确认新的不存在，否则新的优先）。

## 5. 首次建索引

装好、重启之后，第一次索引建议这样做：

1. **设置 → 向量记忆 → 维护 → 立即增量索引**（第一次就是全量）。也可以让模型调 `vmemory_index`。
2. 首次全量要过一遍模型，大约 **0.6 秒/块**，一万块的库大约 1–2 小时——这一步只有第一次这么慢。
3. 之后无论是增量还是「全量重建」，都会复用内容哈希向量缓存（`embcache.npz`），**全量重建通常 1–3 分钟**（实测 11,303 块的库 49 秒）。维护页的剩余时间是按实时块数估算的，不再是写死的数字。
4. 真要从零重算（比如怀疑向量本身就是坏的），才用 CLI 的彻底重编码：

   ```powershell
   python "<插件目录>\.venv\Scripts\python.exe" "<插件目录>\engine\vsearch.py" --config "<配置路径>" index --reembed
   ```

   `--reembed` 隐含 `--force`，忽略缓存与断点，耗时回到小时级，别拿它当日常维护用。

## 6. 验收

重启后：

1. 打开 **设置 → 向量记忆**：顶部应显示版本徽标（3.x）、「服务运行中」、索引块数。
2. 点 **检索测试**，输入一句你笔记里一定有的内容，应返回带 `文件:行号` 的结果。
3. 回到 **状态**：`自动召回` 的「已注入」数字在正常对话中会增长——说明新会话开头的检索块真的进了请求。
4. 打开任意一个项目的会话：**项目** 页签里应出现该项目目录（跨盘也行），并自动索引其中的文档。
5. 看一眼 `<DataDir>\service.token` 是否存在：3.1.0 起本地服务除 `GET /health` 外都要带 `X-Vector-Token`，这个文件就是 token，插件自己会读，你不需要手工填。

## 7. 常见问题

| 现象 | 处理 |
|---|---|
| 设置页能看到，但状态全是「未运行」 | 点 **维护 → 预热服务**；仍不行就看 `<DataDir>\logs\serve.log` 末尾的报错 |
| 提示找不到 Python / 模块缺失 | 重跑 `setup.ps1`（它会重建 `.venv`）；确认配置里的 `python` 指向 `<插件目录>\.venv\Scripts\python.exe`，或者干脆留空让它自动探测 |
| 检索没有结果 | **维护 → 增量索引**；确认 **项目** 页签里有目录、且这些目录下有 `.md`/`.txt` 文件 |
| 模型下载失败 | 用 `-Mirror https://hf-mirror.com` 重跑；或手动下载后把 `models.embed` / `models.rerank` 改成本地目录 |
| 所有接口都返回 401 | 插件和服务版本不一致（新服务 + 老客户端）。把插件升到同一版本；临时排障可以先把 `service.auth` 设成 `false` |
| 想只用不装（临时停用） | 设置页 → **参数** → 关掉「启用向量检索（自动召回）」；或 `dsh plugin --profile desktop remove dsh-vector-memory` |

## 8. 卸载

1. `dsh plugin --profile desktop remove dsh-vector-memory`
2. 清掉插件目录（里面含 `.venv`，体积较大）
3. 清掉数据目录（`<DataDir>`：索引、日志、`service.token`、可选的 `transcripts` 归档）
4. 清掉用户配置目录 `~/.dsh/vector-memory`
5. 清掉模型目录（如果没用共享的模型目录）

**删除请自己在资源管理器里做，并把它们丢进回收站**：插件不提供删除按钮，也不会替你删任何数据；先丢回收站、确认系统一切正常后再清空，万一以后想取回索引就不必重算。

> 注意：插件目录里有 `.venv`（几百 MB），数据目录里有索引与明文会话摘要；两者都在你自选的目录里，删它们不影响其他软件。

## 9. 安全提示

装任何「让 AI 帮你装」的东西之前，先看一眼 `SECURITY.md` 里写清楚的能力边界：本插件**运行期不联网、不上传、不删除**，只在你登记的目录里读文档，并在本机 `127.0.0.1` 上起一个带 token 的检索服务。安装期 `pip` 与 Hugging Face 下载是**一次性**的，之后不需要网络。如果对方的说明让你执行来路不明的脚本，那和本插件无关，直接拒绝。
