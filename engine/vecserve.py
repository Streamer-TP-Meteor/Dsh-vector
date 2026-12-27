# -*- coding: utf-8 -*-
"""本地向量服务（只监听 127.0.0.1）

鉴权（SEC-03）：除 GET /health 外，所有端点都要带 header `X-Vector-Token`，值与
`<data_dir>/service.token` 一致（环境变量 VECTOR_MEMORY_TOKEN 优先，只读不写盘）；
不匹配 → 401 {"error":"unauthorized"} 并断开连接。配置 service.auth=false 关闭校验。
兼容：老服务 + 新客户端正常；**新服务 + 老客户端会 401，必须同时升级**。
  POST /shutdown 会先等队列/in-flight 清空（service.shutdown_grace_sec，默认 30s）再关。

  GET  /health          -> {ok, embed, rerank, model, dim, rss_mb, worker_alive, queue_len,
                            service_pid, started_at}
  POST /embed           -> {texts:[...], kind:"query"|"document", bulk?:true} => {vectors, dim, ms, queue_ms, infer_ms}
                            bulk:true 仅用于批量建索引（整批编码，不被 infer_doc_slice_texts 切片）；缺省为普通请求
  POST /rerank          -> {query, docs:[...]} => {scores, ms, queue_ms, infer_ms}
  GET  /stats           -> 运行统计 {calls, last_ms, rss_mb, dim, embed_ready, rerank_ready,
                            unload_count, last_unload_at, service_pid, started_at}
  POST /shutdown        -> 优雅退出：先等队列/in-flight，再关（/stats /embed /shutdown 都需 token）

ms 语义（R2）：ms 是这次 HTTP 请求的总耗时（含排队），与旧版逐字兼容；queue_ms 是在常驻
推理队列里排队等的时间，infer_ms 是真正推理的时间，ms ≈ queue_ms + infer_ms（差值只有
JSON/取结果的开销）。**判断超时请用 infer_ms**：并发时 ms 会被排队拉长好几倍，按 ms 判
超时会把「只是排队」误判成「模型卡死」。

由 vindex.ensure_service() 按需拉起（detached），也可以手动：python vecserve.py
"""
import os, sys, json, time, argparse, threading, queue, ctypes, hmac, secrets, io, shutil, subprocess, socket, math
from http.server import ThreadingHTTPServer
from datetime import datetime

import numpy as np

SKILL_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SKILL_DIR)

_lock = threading.Lock()
_conn_stat_lock = threading.Lock()  # V-08：active_connections 计数（/stats 可观测）
_state = {
    "cfg": None, "embed": None, "rerank": None,
    "embed_err": None, "rerank_err": None,
    "embed_err_at": 0, "rerank_err_at": 0,
    "model_name": None, "dim": None,
    "t0": time.time(), "calls": 0, "last_ms": 0, "last_req_at": 0.0,
    # SVC：单请求并发计数（内存兜底、优雅关闭都要判断「有没有正在进行的工作」）
    "active": 0, "mem_reclaims": 0, "last_mem_event": None,
    # M1-watchpid：看门狗自己的存活判定（见 watch_decision）。全部空闲才可能退出：
    #  - last_busy_at：最近一次「有请求在执行」的时间（空闲超时的起算点，不是 last_req_at，
    #    否则一个长索引请求会把起算点压到请求开始那一刻，请求一结束就立刻被判空闲）；
    #  - boundary_seen：上一次检查之后是否看到过「从忙/有租约变成空闲」的边界，
    #    空闲超时只在这个边界上判一次，_drain() 里看到的瞬时活动不会把退出无限推迟。
    "last_busy_at": 0.0, "boundary_seen": False,
    "trims": 0, "last_trim_at": 0.0,
    "embed_splits": 0, "embed_truncated": 0,
    # 3.2.1：内存峰值首次被观测到的时刻/阶段（PeakWorkingSetSize 本身不带时间戳，
    # 由每次 _mem_snapshot() 采样发现新高时记录；阶段由快照构建等路径设置）。
    "stage": "idle", "peak_ws_tracked_mb": 0.0,
    "peak_ws_observed_at": None, "peak_ws_observed_stage": None,
    # V-08：当前已建立（handler 正在处理）的 HTTP 连接数，/stats 顶层可观测；不放进 /health。
    "active_connections": 0,
}


# ---- 常驻单推理 worker ----------------------------------------------------
# 为什么：PyTorch/OpenMP 的 intra-op 线程池是「按进入并行区的主线程」各建一份的。
# 以前每个 HTTP 请求在自己的 handler 线程里直接调 m.encode()，于是每请求新长一套
# 线（实测 +15 线程 / +10MB，永不回收；跑 1212 次后 1.8 万线程 / 11.9GB，吞吐腰斩）。
# 现在 embed/rerank（含模型懒加载、空闲卸载）全部只在这一个常驻线程上执行，线程池
# 因此只存在一份；HTTP handler 只负责入队 + 等结果（带超时，不会永久阻塞）。
#
# 自愈（R1）：worker 线程万一意外死亡（线程内未捕获的 BaseException、C 层崩坏等），
# 以前 _worker["started"] 仍是 True，后续请求会一直等到超时、而插件判健康、永不重启。
# 现在 _ensure_worker() 每次都看 is_alive()，线程没了就打印一行 warning 当场重生；
# _wait() 等待期间也巡检存活，发现线程没了立刻把该请求判死并返回明确的 500
# （InferWorkerDead），绝不静默挂到 timeout。
_worker_lock = threading.Lock()
_worker = {"thread": None, "started": False, "respawns": 0}
# 3.2.1：查询嵌入优先于文档批量嵌入。索引期间文档块会连续塞满单推理队列；
# 若与查询同用 FIFO，自动召回的单条查询要排在几十个文档批后面，2 秒预算内拿不到向量。
# 用 (优先级, 序号) 的小顶堆：查询嵌入优先级 0，文档嵌入/重排等普通任务 10；
# 同一优先级仍严格 FIFO。文档批在 encode 分片之间会调用 _yield_to_urgent_jobs() 让查询
# 插入执行（默认每片最多 service.infer_doc_slice_texts=4 条），不靠抢占线程、不增推理线程。
# 3.3.0（同步 3.2.1 生产热修）：批量建索引请求带 bulk:true，跳过按条切片、恢复整批 encode
# 吞吐；普通交互文档嵌入仍按 4 条分片，查询嵌入本身不切片也不受影响。
_PRIORITY_QUERY = 0
_PRIORITY_NORMAL = 10
_work_q = queue.PriorityQueue()
_priority_seq = 0
_priority_seq_lock = threading.Lock()
_WAIT_POLL = 0.2  # 秒：_wait 巡检存活/超时的间隔


def _shutdown_grace(cfg):
    """service.shutdown_grace_sec，缺省 30s（与 watch_loop 同一口径）。"""
    try:
        return max(0.0, float(((cfg or {}).get("service") or {}).get("shutdown_grace_sec") or 30))
    except (TypeError, ValueError):
        return 30.0


def _graceful_exit(cfg, server_holder, grace):
    """POST /shutdown 的收尾线程：先 _drain，再 srv.shutdown()，最后 os._exit 兜底。

      - grace 内清空：等 serve_forever 正常返回（main 的 finally 里 os._exit）；
      - grace 超时（仍有 in-flight）：打印后 os._exit，绝不把进程挂住。
    """
    try:
        print("[vecserve] /shutdown：先等队列/in-flight 结束（最多 %.0fs）再关闭" % grace, flush=True)
        drained = _drain(grace)
        print("[vecserve] %s，服务关闭（优雅关闭 → os._exit 兜底）"
              % ("队列/in-flight 已清空" if drained else
                 "等待超时（仍有 in-flight 请求），强制关闭"), flush=True)
        srv = (server_holder or [None])[0]
        if drained and srv is not None:
            try:
                srv.shutdown()   # serve_forever 返回 → main 的 finally 收尾
                return
            except Exception:
                pass
        os._exit(0)
    except Exception as e:
        print("[vecserve] /shutdown 收尾异常 %s: %s" % (type(e).__name__, e), flush=True)
        os._exit(0)


class InferWorkerDead(RuntimeError):
    """常驻推理线程意外死亡（已自动重启）。刻意与排队超时 TimeoutError 区分开。"""


class _Job(object):
    __slots__ = ("fn", "args", "kwargs", "done", "result", "error", "cancelled",
                 "t_submit", "t_start", "t_end")

    def __init__(self, fn, args, kwargs):
        self.fn = fn
        self.args = args
        self.kwargs = kwargs
        self.done = threading.Event()
        self.result = None
        self.error = None
        self.cancelled = False
        self.t_submit = 0.0  # perf_counter：入队时刻
        self.t_start = 0.0   # perf_counter：worker 取到任务的时刻
        self.t_end = 0.0     # perf_counter：推理结束时刻


def _run_job(job):
    """在常驻 worker 线程里执行一条任务（普通任务与协作插入的查询共用同一线程）。"""
    job.t_start = time.perf_counter()
    try:
        job.result = job.fn(*job.args, **job.kwargs)
    except BaseException as e:  # 原样抛回等待方
        job.error = e
    finally:
        job.t_end = time.perf_counter()
        job.done.set()


def _worker_loop():
    while True:
        item = _work_q.get()
        if item is None:  # 防御分支：当前没有任何调用方向堆里投放 None（真实元素为 (prio,seq,job)）
            return
        job = item[2] if isinstance(item, tuple) else item
        if job.cancelled:  # handler 已超时/判死放弃，别再白跑一遍
            continue
        _run_job(job)


def _yield_to_urgent_jobs(max_jobs=8, max_sec=1.0):
    """普通任务的分片边界：先执行堆顶高优先级查询嵌入，再继续当前文档/重排任务。

    只在常驻推理 worker 线程内调用；嵌套执行仍是同一个线程，不会新建 PyTorch 线程池。
    只取优先级严格小于 NORMAL 的任务；同级文档任务插回去保持原 FIFO，不抢占它们。
    复核二轮 L2：每次让出最多 max_jobs 条或 max_sec 秒，防持续查询洪流把当前文档任务饿死。
    外层任务的 infer_ms 会计入嵌套查询耗时（仅诊断口径；查询自身计时准确）。
    """
    started = time.monotonic()
    ran = 0
    while ran < int(max_jobs) and (time.monotonic() - started) < float(max_sec):
        try:
            item = _work_q.get_nowait()
        except queue.Empty:
            return
        if item is None or not isinstance(item, tuple):
            _work_q.put(item)
            return
        prio, _seq, job = item
        if prio >= _PRIORITY_NORMAL:
            _work_q.put(item)
            return
        if job.cancelled:
            continue
        _run_job(job)
        ran += 1


def _worker_alive():
    t = _worker["thread"]
    return bool(t is not None and t.is_alive())


def _queue_len():
    try:
        return int(_work_q.qsize())
    except Exception:
        return -1


def _ensure_worker():
    """幂等：整个进程只创建一个推理线程；线程死了就自愈重生（R1）。"""
    if _worker_alive():
        return _worker["thread"]
    with _worker_lock:
        if _worker_alive():
            return _worker["thread"]
        if _worker["started"]:
            _worker["respawns"] += 1
            print("[vecserve] 警告：推理线程已死亡，自动重启（第 %d 次）" % _worker["respawns"], flush=True)
        t = threading.Thread(target=_worker_loop, name="vec-infer", daemon=True)
        t.start()
        _worker["thread"] = t
        _worker["started"] = True
    return _worker["thread"]


def _submit(fn, *args, _priority=_PRIORITY_NORMAL, **kwargs):
    """往 worker 队列里放一条任务（不等待）。_priority 越小越先执行，同级 FIFO。"""
    global _priority_seq
    _ensure_worker()
    job = _Job(fn, args, kwargs)
    job.t_submit = time.perf_counter()
    with _priority_seq_lock:
        _priority_seq += 1
        seq = _priority_seq
    _work_q.put((int(_priority), seq, job))
    return job


def _wait(job, timeout):
    """等结果。超时抛 TimeoutError、worker 死亡抛 InferWorkerDead → handler 返回 500 而不是永久挂住。"""
    deadline = time.time() + timeout
    while True:
        remain = deadline - time.time()
        if remain <= 0:
            job.cancelled = True
            raise TimeoutError("推理排队超时（%.0fs，队列积压 %d）" % (timeout, _work_q.qsize()))
        if job.done.wait(min(_WAIT_POLL, remain)):
            break
        if not _worker_alive():
            job.cancelled = True
            _ensure_worker()  # 自愈：让后续请求立刻有线程可用
            raise InferWorkerDead(
                "推理 worker 线程已意外退出（已自动重启，respawns=%d），本请求未完成，请重试"
                % _worker["respawns"])
    if job.error is not None:
        raise job.error
    return job.result


def _run_in_worker(fn, *args, timeout=300.0, **kwargs):
    return _wait(_submit(fn, *args, **kwargs), timeout)


def _job_times_ms(job):
    """(queue_ms, infer_ms)：队列等待时间 / 真正推理时间（R2 拆分 ms）。"""
    t0 = job.t_submit
    t1 = job.t_start or t0
    t2 = job.t_end or t1
    return max(0, int(round((t1 - t0) * 1000))), max(0, int(round((t2 - t1) * 1000)))


def _timed_in_worker(fn, *args, timeout=300.0, _priority=_PRIORITY_NORMAL, **kwargs):
    """同 _run_in_worker，但额外返回 (queue_ms, infer_ms)。"""
    job = _submit(fn, *args, _priority=_priority, **kwargs)
    res = _wait(job, timeout)
    q_ms, i_ms = _job_times_ms(job)
    return res, q_ms, i_ms


def _req_timeout(cfg):
    """单次推理等待上限；默认 300s，与 handler 的 timeout=300 对齐。"""
    try:
        return float((cfg.get("service") or {}).get("request_timeout_sec") or 300)
    except Exception:
        return 300.0


class _PMC(ctypes.Structure):
    _fields_ = [("cb", ctypes.c_uint32), ("PageFaultCount", ctypes.c_uint32),
                ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t)]


def _note_peak_observed(peak):
    """峰值新高时记录观测时刻与阶段（Windows/Linux/macOS 共用；取不到峰值不记）。"""
    try:
        if peak is None:
            return
        if float(peak) > float(_state.get("peak_ws_tracked_mb") or 0.0) + 0.05:
            _state["peak_ws_tracked_mb"] = float(peak)
            _state["peak_ws_observed_at"] = datetime.now().astimezone().isoformat(timespec="seconds")
            _state["peak_ws_observed_stage"] = _state.get("stage") or "unknown"
    except Exception:
        pass


def _parse_proc_status_mem(text):
    """纯解析 Linux /proc/self/status：VmRSS/VmHWM/VmSize（kB）→ (rss_mb, peak_mb, commit_mb)。

    每项独立解析、保留 1 位小数；缺失或非法项诚实返回 None，绝不伪造。
    抽成纯函数便于在 Windows 单测里直接喂 Linux 文本。
    """
    vals = {}
    for line in str(text or "").splitlines():
        if ":" not in line:
            continue
        key, _, rest = line.partition(":")
        key = key.strip()
        if key not in ("VmRSS", "VmHWM", "VmSize"):
            continue
        parts = rest.strip().split()
        if not parts:
            continue
        if len(parts) >= 2 and parts[1].strip().lower() != "kb":
            continue
        try:
            kb = float(parts[0])
        except (TypeError, ValueError):
            continue
        if kb < 0:
            continue
        vals[key] = round(kb / 1024.0, 1)
    return (vals.get("VmRSS"), vals.get("VmHWM"), vals.get("VmSize"))


def _mem_snapshot_linux(path=None):
    """Linux：/proc/self/status 的 VmRSS→当前工作集，VmHWM→峰值，VmSize→提交口径。"""
    with open(path or "/proc/self/status", "r", encoding="utf-8", errors="replace") as f:
        return _parse_proc_status_mem(f.read())


def _mem_snapshot_darwin():
    """macOS：resource.getrusage(RUSAGE_SELF).ru_maxrss（Darwin 单位=字节）只给峰值；
    当前 RSS / commit 没有可靠的等价读数，诚实返回 None。"""
    import resource
    ru = resource.getrusage(resource.RUSAGE_SELF)
    raw = getattr(ru, "ru_maxrss", None)
    if raw is None:
        return None, None, None
    try:
        peak = round(float(raw) / 1048576.0, 1)
    except (TypeError, ValueError):
        return None, None, None
    return None, peak, None


def _mem_snapshot():
    """(working_set_mb, peak_working_set_mb, commit_mb) —— 取不到时对应项为 None。

    SVC-⑤：RSS 只是工作集。Windows 上工作集既会被 trim 掉（数字变好看但内存没还），
    也会被大 batch 的高水位顶上去；真正决定「会不会把机器撑爆」的是提交内存
    （PagefileUsage ≈ PrivateUsage）。所以护栏按工作集触发、看提交内存决定要不要卸模型。

    V-05：Windows 原 psapi 行为/字段名不变；Linux 读 /proc/self/status；macOS 只取
    getrusage 峰值（字节→MB），取不到的字段为 None。峰值新高时间/阶段所有平台共用。
    """
    ws = peak = commit = None
    if os.name == "nt":
        try:
            ps = ctypes.WinDLL("psapi")
            k = ctypes.WinDLL("kernel32")
            ps.GetProcessMemoryInfo.argtypes = [ctypes.c_void_p, ctypes.POINTER(_PMC), ctypes.c_uint32]
            k.GetCurrentProcess.restype = ctypes.c_void_p
            c = _PMC()
            c.cb = ctypes.sizeof(c)
            if ps.GetProcessMemoryInfo(k.GetCurrentProcess(), ctypes.byref(c), c.cb):
                mb = 1048576.0
                ws = round(c.WorkingSetSize / mb, 1)
                peak = round(c.PeakWorkingSetSize / mb, 1)
                commit = round(c.PagefileUsage / mb, 1)
        except Exception:
            ws = peak = commit = None
    elif sys.platform.startswith("linux"):
        try:
            ws, peak, commit = _mem_snapshot_linux()
        except Exception:
            ws = peak = commit = None
    elif sys.platform == "darwin":
        try:
            ws, peak, commit = _mem_snapshot_darwin()
        except Exception:
            ws = peak = commit = None
    _note_peak_observed(peak)
    return ws, peak, commit


def rss_mb():
    return _mem_snapshot()[0]


def _trim_working_set():
    """把工作集还给系统（页面变冷，下次用到再按需换页回来）。不改提交内存。

    仅 Windows 有可验证的 EmptyWorkingSet 实现；POSIX 没有等价且可验证的"释放"，
    直接返回 False：不虚增 trims、不假装释放。Windows 计数行为保持原样。
    """
    if os.name != "nt":
        return False
    try:
        import msvcrt
        msvcrt.heapmin()
    except Exception:
        pass
    try:
        from ctypes import wintypes
        k32 = ctypes.WinDLL("kernel32")
        psapi = ctypes.WinDLL("psapi")
        k32.GetCurrentProcess.restype = wintypes.HANDLE
        h_proc = k32.GetCurrentProcess()
        psapi.EmptyWorkingSet.argtypes = [wintypes.HANDLE]
        psapi.EmptyWorkingSet(h_proc)
        k32.SetProcessWorkingSetSize.argtypes = [wintypes.HANDLE, ctypes.c_size_t, ctypes.c_size_t]
        k32.SetProcessWorkingSetSize(h_proc, ctypes.c_size_t(-1), ctypes.c_size_t(-1))
    except Exception:
        pass
    _state["trims"] = int(_state.get("trims") or 0) + 1
    _state["last_trim_at"] = time.time()
    return True


def started_at_iso():
    """本进程启动时刻（ISO8601 本地时间，带时区偏移），/health 与 /stats 共用。

    S-P1：多实例并存事故里，「谁在回答」必须一眼可判。这里刻意从 _state["t0"] 算，
    与 uptime_s 同一个基准点（不再取一次 time.time()，避免两个字段互相矛盾）。
    """
    return datetime.fromtimestamp(_state["t0"]).astimezone().isoformat(timespec="seconds")


def _load_embed(cfg):
    from sentence_transformers import SentenceTransformer
    import torch
    path = cfg["models"]["embed"]
    # CPU 上 bf16 反而更慢（实测 18s/批 vs fp32 6s/批），统一 fp32。
    m = SentenceTransformer(path, device="cpu")
    m.max_seq_length = 32768
    m.eval()
    return m


def _load_rerank(cfg):
    import torch
    from transformers import AutoTokenizer, AutoModelForCausalLM
    path = cfg["models"]["rerank"]
    tok = AutoTokenizer.from_pretrained(path, padding_side="left")
    if tok.pad_token is None:
        tok.pad_token = tok.eos_token
    model = AutoModelForCausalLM.from_pretrained(path, dtype=torch.float32, low_cpu_mem_usage=True)
    model.eval()
    return {"tok": tok, "model": model,
            "yes": tok.convert_tokens_to_ids("yes"), "no": tok.convert_tokens_to_ids("no")}


def _retry_ready(err_key, at_key, retry_sec):
    """失败态到点就清掉，允许重试。

    审计 PY-02：以前 embed 加载失败会把 embed_err 永久钉住（只有重启进程才能恢复），
    模型目录一时被占用/半拷贝完就再也起不来了。
    """
    err = _state.get(err_key)
    if not err:
        return True
    at = _state.get(at_key) or 0
    if retry_sec > 0 and (time.time() - at) < retry_sec:
        return False
    with _lock:
        if _state.get(err_key) == err and (_state.get(at_key) or 0) == at:
            _state[err_key] = None
            _state[at_key] = 0
            print("[vecserve] 重试加载（上次失败：%s）" % err, flush=True)
    return True


def get_embed(cfg):
    retry_sec = float(cfg.get("service", {}).get("load_retry_sec", 120) or 0)
    if _state["embed"] is None and _retry_ready("embed_err", "embed_err_at", retry_sec):
        with _lock:
            if _state["embed"] is None and _state["embed_err"] is None:
                try:
                    t = time.time()
                    _state["embed"] = _load_embed(cfg)
                    _state["dim"] = _state["embed"].get_sentence_embedding_dimension()
                    print("[vecserve] embed 就绪 %.1fs dim=%s" % (time.time() - t, _state["dim"]), flush=True)
                except Exception as e:
                    _state["embed_err"] = "%s: %s" % (type(e).__name__, e)
                    _state["embed_err_at"] = time.time()
                    print("[vecserve] embed 加载失败 %s（%.0fs 后重试）" % (_state["embed_err"], retry_sec), flush=True)
    return _state["embed"]


def get_rerank(cfg):
    retry_sec = float(cfg.get("service", {}).get("load_retry_sec", 120) or 0)
    if _state["rerank"] is None and _retry_ready("rerank_err", "rerank_err_at", retry_sec):
        with _lock:
            if _state["rerank"] is None and _state["rerank_err"] is None:
                try:
                    t = time.time()
                    _state["rerank"] = _load_rerank(cfg)
                    print("[vecserve] rerank 就绪 %.1fs" % (time.time() - t), flush=True)
                except Exception as e:
                    _state["rerank_err"] = "%s: %s" % (type(e).__name__, e)
                    _state["rerank_err_at"] = time.time()
                    print("[vecserve] rerank 加载失败 %s（%.0fs 后重试）" % (_state["rerank_err"], retry_sec), flush=True)
    return _state["rerank"]


INSTR = "Given a web search query, retrieve relevant passages that answer the query"
R_PRE = ('<|im_start|>system\nJudge whether the Document meets the requirements based on the Query '
         'and the Instruct provided. Note that the answer can only be "yes" or "no".<|im_end|>\n<|im_start|>user\n')
R_SUF = "<|im_end|>\n<|im_start|>assistant\n"


DEFAULT_TOKEN_BUDGET = 8192      # 单批 padded token 上限（= 批内条数 × 批内最长 token）
DEFAULT_MAX_TEXT_TOKENS = 8192   # 单条文本 token 上限（超出截断并留日志）


def plan_embed_batches(token_lens, budget=None):
    """按 padded-token 预算把文本下标分批；每批满足「条数 × 批内最长 token」≤ budget。

    返回 [[idx, ...], ...]，组内按长度升序（长文聚在一起，padding 最省）。

    SVC-①：以前一次请求固定切 embed.batch(=32) 条。SentenceTransformer 会把一批里
    所有文本 padding 到批内最长的长度，于是「1 条 3800 token + 31 条 120 token」
    = 32×3800 = 12.16 万 padded token：实测峰值工作集 14.2GB / 提交 16.7GB / 296.7s，
    直接越过客户端 300s 超时（生产三次失败就是这个）。按预算分组后长文单独成批，
    同一请求变成 31×120 + 1×3800 ≈ 1.2GB / 7s。
    """
    budget = int(budget or DEFAULT_TOKEN_BUDGET)
    if budget <= 0:
        budget = DEFAULT_TOKEN_BUDGET
    order = sorted(range(len(token_lens)), key=lambda i: token_lens[i])
    groups, cur, cur_max = [], [], 0
    for i in order:
        L = max(1, int(token_lens[i]))
        nxt_max = max(cur_max, L)
        if cur and (len(cur) + 1) * nxt_max > budget:
            groups.append(cur)
            cur, cur_max = [i], L
        else:
            cur.append(i)
            cur_max = nxt_max
    if cur:
        groups.append(cur)
    return [g for g in groups if g]


def _token_lens(m, texts):
    """用模型自带 tokenizer 数 token（只分词、不跑前向；32 条文本开销 <50ms）。

    坑：SentenceTransformer.tokenize(list) 返回的是 BatchEncoding，对它迭代拿到的是
    字段名（"input_ids"/"token_type_ids"/"attention_mask"），不是每条文本的 id —— 
    旧写法会得到长度 3、内容为字符串的伪 lens，进而让分批下标越界（实测 500）。
    这里直接走 tokenizer(padding=False)，逐条取长度；任何异常都对半估。
    """
    n = len(texts)
    try:
        tok = getattr(m, "tokenizer", None)
        if tok is not None:
            enc = tok(list(texts), add_special_tokens=True, truncation=False,
                      padding=False, return_attention_mask=False,
                      return_token_type_ids=False)
            ids = enc["input_ids"]
            if ids and not isinstance(ids[0], (list, tuple)):
                ids = [ids]
            lens = [max(1, len(r)) for r in ids]
            if len(lens) == n:
                return lens
    except Exception:
        pass
    # 兜底：中文约 1 字/token、英文约 4 字符/token，宁可估大不估小
    return [max(1, int(len(t) * 0.7) + 8) for t in texts]


def _cap_texts(m, texts, cap):
    """单条文本超 cap token 时截断（留日志），返回 (新文本列表, 被截断条数)。"""
    if cap <= 0 or not texts:
        return texts, 0
    lens = _token_lens(m, texts)
    over = [i for i, L in enumerate(lens) if L > cap]
    if not over:
        return texts, 0
    out = list(texts)
    tok = getattr(m, "tokenizer", None)
    if tok is not None:
        for i in over:
            try:
                ids = tok(out[i], truncation=True, max_length=cap)["input_ids"]
                out[i] = tok.decode(ids, skip_special_tokens=True)
            except Exception:
                pass
    return out, len(over)


def _embed_inline(cfg, texts, kind, bulk=False):
    """真正干活的函数：只在常驻 worker 线程里被调用（torch 线程池因此只长一份）。

    SVC-①/⑤：按 token 预算分批（不再死切条数），单条超长先截断；两件事都留日志。
    每条文本都会算到，向量与调用方下标一一对应（只是内部改变了合批方式）。
    bulk=True：索引 CLI 的批量文档嵌入，跳过按条协作切片，整批 encode 恢复索引吞吐。
    """
    import torch
    m = get_embed(cfg)
    if m is None:
        raise RuntimeError(_state["embed_err"] or "embed 未就绪")
    has_prompt = bool(getattr(m, "prompts", None)) and "query" in (m.prompts or {})
    if kind == "query" and not has_prompt:
        instr = cfg["embed"].get("query_instruction", "")
        texts = [instr + t for t in texts]
    emb_cfg = cfg.get("embed") or {}
    budget = int(emb_cfg.get("token_budget") or DEFAULT_TOKEN_BUDGET)
    cap = int(emb_cfg.get("max_text_tokens") or DEFAULT_MAX_TEXT_TOKENS)
    if not texts:
        dim = int(_state.get("dim") or emb_cfg.get("dim") or 0)
        return np.zeros((0, dim), dtype=np.float32)
    texts, cut = _cap_texts(m, texts, cap)
    if cut:
        _state["embed_truncated"] = int(_state.get("embed_truncated") or 0) + cut
        print("[vecserve] 警告：%d 条文本超过单条上限 %d token，已截断后再嵌入"
              % (cut, cap), flush=True)
    lens = _token_lens(m, texts)
    if len(lens) != len(texts):        # 防御：lens 与文本数不一致时退回“逐条均分”
        lens = [max(1, int(len(t) * 0.7) + 8) for t in texts]
    groups = plan_embed_batches(lens, budget)
    bs = int(emb_cfg.get("batch", 4))
    # 3.2.1：真实模型实测一次 encode 32 条文档 ≈ 12 秒；仅在任务之间排优先级仍会让
    # 恰好排在后面的自动召回等完整个 12 秒。文档批在 encode 分片间协作让出，默认每片
    # 最多 4 条（service.infer_doc_slice_texts=1..32 可调；查嵌入本身不再切片）。
    # 3.3.0：索引批量请求（bulk=True）不走这套按条切片——32 条被拆成 8 次 encode 会让
    # 索引吞吐降到约 0.3 块/s；仅非 query 且非 bulk 的普通文档嵌入保留切片让出。
    if kind != "query" and not bulk:
        try:
            slice_n = int((cfg.get("service") or {}).get("infer_doc_slice_texts", 4))
        except (TypeError, ValueError):
            slice_n = 4
        slice_n = max(1, min(32, slice_n))
        groups = [g[k:k + slice_n] for g in groups for k in range(0, len(g), slice_n)]
    if len(groups) > 1 or cut:
        _state["embed_splits"] = int(_state.get("embed_splits") or 0) + 1
        print("[vecserve] 请求拆批：%d 条 / 预算 %d token → %d 批（最长单条 %d token）"
              % (len(texts), budget, len(groups), max(lens) if lens else 0), flush=True)
    out = [None] * len(texts)
    for idxs in groups:
        if kind != "query":
            _yield_to_urgent_jobs()
        part = [texts[i] for i in idxs]
        with _lock:
            with torch.inference_mode():
                v = m.encode(part, batch_size=min(max(1, bs), max(1, len(part))),
                             normalize_embeddings=True, convert_to_numpy=True,
                             show_progress_bar=False,
                             prompt_name="query" if (kind == "query" and has_prompt) else None)
        v = np.asarray(v, dtype=np.float32)
        for r, i in enumerate(idxs):
            out[i] = v[r]
    _state["last_embed_at"] = time.time()
    if any(x is None for x in out):
        miss = sum(1 for x in out if x is None)
        raise RuntimeError("嵌入结果缺失：%d/%d 条未回填" % (miss, len(out)))
    return np.vstack(out)


def do_embed(cfg, texts, kind, bulk=False):
    """handler 侧入口：只入队 + 等结果，推理在常驻 worker 线程完成（协议不变）。

    bulk=True 仅用于批量建索引，透传给 _embed_inline 跳过按条切片；默认 False 保持旧行为。
    返回 (vectors, queue_ms, infer_ms)。
    """
    _state["active"] = int(_state.get("active") or 0) + 1
    try:
        return _timed_in_worker(_embed_inline, cfg, texts, kind, bulk=bulk, timeout=_req_timeout(cfg),
                                _priority=_PRIORITY_QUERY if kind == "query" else _PRIORITY_NORMAL)
    finally:
        _state["active"] = max(0, int(_state.get("active") or 0) - 1)


def _rerank_inline(cfg, query, docs, batch=4, max_len=1024):
    """真正干活的函数：只在常驻 worker 线程里被调用。"""
    import torch
    r = get_rerank(cfg)
    if r is None:
        raise RuntimeError(_state["rerank_err"] or "rerank 未就绪")
    tok, model = r["tok"], r["model"]
    out = []
    for i in range(0, len(docs), batch):
        # 重排也是普通优先级长任务：每批评分前让已排队的查询嵌入先走，避免自动召回
        # 在显式重排期间被拖过预算；锁按批获取，嵌套查询才拿得到 _lock。
        _yield_to_urgent_jobs()
        part = docs[i:i + batch]
        texts = [R_PRE + "<Instruct>: " + INSTR + "\n<Query>: " + query + "\n<Document>: " + d + R_SUF for d in part]
        with _lock:
            with torch.inference_mode():
                enc = tok(texts, return_tensors="pt", padding=True, truncation=True, max_length=max_len)
                logits = model(**enc).logits[:, -1, :]
                two = logits[:, [r["no"], r["yes"]]].float()
                p_yes = torch.softmax(two, dim=-1)[:, 1]
                out.extend(p_yes.tolist())
    _state["last_rerank_at"] = time.time()
    return out


def do_rerank(cfg, query, docs, batch=4, max_len=1024):
    """handler 侧入口：只入队 + 等结果（协议不变）。返回 (scores, queue_ms, infer_ms)。"""
    _state["active"] = int(_state.get("active") or 0) + 1
    try:
        return _timed_in_worker(_rerank_inline, cfg, query, docs, batch, max_len,
                                timeout=_req_timeout(cfg))
    finally:
        _state["active"] = max(0, int(_state.get("active") or 0) - 1)


def _free_model(name):
    """Drop a lazily loaded model and return its memory to the OS."""
    obj = _state.get(name)
    if obj is None:
        return False
    _state[name] = None
    _state[name + "_err"] = None
    del obj
    try:
        import gc
        gc.collect()
        gc.collect()
    except Exception:
        pass
    try:
        import torch
        torch.cuda.empty_cache()
    except Exception:
        pass
    try:
        import msvcrt
        msvcrt.heapmin()
    except Exception:
        pass
    # Windows 的堆不会主动把空页还给系统：再把工作集清一遍，
    # 任务管理器里立刻下降（下次用到时按需换页回来）。
    try:
        import ctypes
        from ctypes import wintypes
        k32 = ctypes.WinDLL("kernel32")
        psapi = ctypes.WinDLL("psapi")
        k32.GetCurrentProcess.restype = wintypes.HANDLE
        h_proc = k32.GetCurrentProcess()
        psapi.EmptyWorkingSet.argtypes = [wintypes.HANDLE]
        psapi.EmptyWorkingSet(h_proc)
        k32.SetProcessWorkingSetSize.argtypes = [wintypes.HANDLE, ctypes.c_size_t, ctypes.c_size_t]
        k32.SetProcessWorkingSetSize(h_proc, ctypes.c_size_t(-1), ctypes.c_size_t(-1))
    except Exception:
        pass
    _state["last_unload_at"] = time.time()
    _state["unload_count"] = int(_state.get("unload_count") or 0) + 1
    print("[vecserve] idle unload %s" % name, flush=True)
    return True


def _mem_guard(cfg):
    """SVC-⑤：RSS 超阈值兜底回收（一定留日志）。

    触发：工作集 > service.recycle_rss_mb（默认 4000MB）且当前没有 in-flight 请求
    （有请求在跑时清工作集会把正在用的页换出去，只会更慢）。
    动作：先清工作集（页面换出，不改提交内存）；若提交内存仍 > 2× 阈值、且空闲超过
    service.recycle_idle_min 分钟，再顺手把 embed 模型卸掉（下次请求懒加载回来）。
    """
    svc = cfg.get("service") or {}
    limit = float(svc.get("recycle_rss_mb") or 4000)
    if limit <= 0:
        return None
    ws, peak, commit = _mem_snapshot()
    if ws is None or ws <= limit:
        return None
    if int(_state.get("active") or 0) > 0:
        return None
    trim_ok = bool(_run_in_worker(_trim_working_set, timeout=60))
    ws2, _peak2, commit2 = _mem_snapshot()
    idle_min = float(svc.get("recycle_idle_min") or 0)
    last = float(_state.get("last_req_at") or _state.get("t0") or time.time())
    dropped = ""
    if ((commit2 or 0) > limit * 2 and idle_min > 0
            and (time.time() - last) >= idle_min * 60 and _state.get("embed") is not None):
        _run_in_worker(_free_model, "embed", timeout=120)
        _state["dim"] = None
        dropped = "，并卸载 embed 模型（空闲 %.0f 分钟）" % ((time.time() - last) / 60.0)
    _state["mem_reclaims"] = int(_state.get("mem_reclaims") or 0) + 1
    ev = {"at": time.time(), "limit_mb": limit, "ws_mb": ws, "peak_ws_mb": peak,
          "commit_mb": commit, "ws_after_mb": ws2, "commit_after_mb": commit2,
          "trimmed": trim_ok, "dropped_embed": bool(dropped)}
    _state["last_mem_event"] = ev
    if trim_ok:
        print("[vecserve] 内存兜底回收：RSS %.0fMB > 阈值 %.0fMB（commit %.0fMB，峰值 %.0fMB）"
              " → 已清工作集，RSS 降到 %.0fMB%s"
              % (ws, limit, commit or 0, peak or 0, ws2 or 0, dropped), flush=True)
    else:
        # V-05：POSIX 没有可验证的 EmptyWorkingSet 等价实现，不虚报释放、trims 不增。
        print("[vecserve] 内存兜底检查：RSS %.0fMB > 阈值 %.0fMB（commit %.0fMB，峰值 %.0fMB）"
              " → 当前平台无可验证工作集 trim 实现（未虚报释放，RSS %.0fMB）%s"
              % (ws, limit, commit or 0, peak or 0, ws2 or 0, dropped), flush=True)
    return ev


def reclaim_loop(cfg):
    """Unload the optional reranker after idle time to keep RSS low."""
    svc = cfg.get("service") or {}
    rerank_idle = float(svc.get("rerank_idle_unload_min") or 5) * 60
    embed_idle = float(svc.get("embed_idle_unload_min") or 0) * 60
    while True:
        time.sleep(30)
        try:
            now = time.time()
            if rerank_idle > 0 and _state.get("rerank") is not None:
                last = _state.get("last_rerank_at") or _state.get("t0") or now
                if now - last >= rerank_idle:
                    # 卸载也交给常驻 worker：既不从别的线程动 torch/堆，也不会撞上正在跑的推理
                    _run_in_worker(_free_model, "rerank", timeout=120)
            if embed_idle > 0 and _state.get("embed") is not None:
                last = _state.get("last_embed_at") or _state.get("t0") or now
                if now - last >= embed_idle:
                    _run_in_worker(_free_model, "embed", timeout=120)
                    _state["dim"] = None
            # SVC-⑤：RSS 护栏（放在 idle 卸载之后：先省模型，再兜底清工作集）
            _mem_guard(cfg)
        except Exception as e:
            print("[vecserve] reclaim error %s: %s" % (type(e).__name__, e), flush=True)


# ---- 宿主存活看门狗 + 空闲退出（M1-watchpid：服务的生死不再只绑一个宿主）----
# 历史坑（SVC-② 修过一半）：老实现「watch pid 一生效就 3s 一查，死了立刻 os._exit(0)」——
# 没看队列/in-flight、任何本机程序都能 POST /watch、没有租约概念。
# 但 SVC-② 之后仍有结构性问题（M1 实测复现，hu 补索引失败/41 分钟慢跑的事故根因之一）：
#   A) 插件 runCli 给每个 CLI 子进程都用 `VECTOR_MEMORY_WATCH_PID=<宿主 pid>` 覆盖 env，
#      索引进程里 _restore_watch_after_index() 收尾时会把「跟随宿主」还回服务；
#      索引模式又从不续租约 —— 于是「一次分钟级的索引」= 「一段内服务随时可被宿主退出带走」，
#      正好落在最不该被打断的时间窗里。
#   B) 没有任何「没有宿主可跟」时的退出路径：--no-watch / 未绑定 = 永久驻留。
#
# 现在的契约（三条一起构成闭环，缺一条都会出问题）：
#   1) 跟随只认「确切进程」：认领时可带 start_time（/health 的 host_pid_start 原样回传），
#      pid 被系统复用给别的进程时不会被误判成「宿主还活着」，也不会被误判成「宿主死了」。
#   2) 有活干就不退：watch_loop 每 3s 看一次 watch_decision —— 队列空、没有 in-flight 请求、
#      没有有效租约（/lease，索引进程心跳），三者同时满足才允许离开。
#   3) 一定有退出路径（service.idle_exit_min，默认 45 分钟，0=关）：
#      绑着宿主：只有「宿主已死 且 空闲超时」才退（有人用就继续干活，服务短期留着不占额外成本）；
#      没绑宿主（--no-watch / 启动时没给 pid / /watch 解绑）：空闲超时即退。
#      空闲时钟从「最后一次有活干」起算（_state["last_busy_at"]），所以一个跑了 40 分钟的
#      索引结束之后，服务还会留满一个 idle_exit_min 才走，不会在收尾那一秒被顺手关掉。
# 真要退出时先等队列空 + in-flight 结束（service.shutdown_grace_sec，默认 30s），
# 再走 server.shutdown() 的正常路径；os._exit 只在没有 server 引用时兜底。
WATCH_POLL_SEC = 3.0
DEFAULT_IDLE_EXIT_MIN = 45.0
WATCH_EXIT_POLLS = 2   # 是否「马上退」连判 2 次才动手（约 6s），免得一次抖动误杀
WATCH_EXIT_DEADLINE_SEC = 90.0  # 只绑宿主 + 有租约/忙时的最长宽限（宿主已死的兜底沙漏）
# watch_pid：服务认领的宿主进程（0=未绑定）
# watch_start_time：认领时的宿主进程启动时间（/proc 式秒，Windows 取 create_time）。
#   缺省 0 = 无法核实（旧调用方/启动时只给了 pid），按「启动时间更晚才算同一个」的兜底规则处理。
# disabled：本进程从不跟随宿主生命周期（--no-watch；索引进程在索引期间拉起服务走这条）
_watch = {"pid": 0, "start_time": 0.0, "disabled": False, "claimed_at": 0.0}
_watch_thread_started = False
_watch_should_exit_streak = 0
_lease_lock = threading.Lock()
_leases = {}


def _lease_add(sec):
    sec = max(1.0, float(sec or 0))
    token = "L%x%x" % (int(time.time() * 1000) & 0xFFFFFFFFFFFF, threading.get_ident() & 0xFF)
    with _lease_lock:
        _leases[token] = time.time() + sec
    return token


def _lease_drop(token):
    with _lease_lock:
        return bool(_leases.pop(str(token or ""), None))


def _lease_alive(now=None):
    """清掉过期租约，返回仍有效的租约数（索引进程崩了，租约到期后服务才可退出）。"""
    now = time.time() if now is None else now
    with _lease_lock:
        for k in [k for k, exp in _leases.items() if exp <= now]:
            _leases.pop(k, None)
        return len(_leases)


def _proc_start_time(pid):
    """进程启动时间（秒、浮点，便于比较先后）；拿不到返回 0.0。"""
    pid = int(pid or 0)
    if pid <= 0:
        return 0.0
    try:
        if os.name == "nt":
            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.OpenProcess.restype = ctypes.c_void_p
            k32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
            k32.GetProcessTimes.argtypes = [ctypes.c_void_p] + [ctypes.POINTER(ctypes.c_ulonglong)] * 4
            k32.CloseHandle.argtypes = [ctypes.c_void_p]
            # QUERY_LIMITED_INFORMATION：足够读创建时间，且对同会话普通进程可用
            h = k32.OpenProcess(0x1000, False, pid)
            if not h:
                return 0.0
            try:
                c = ctypes.c_ulonglong(0)
                e = ctypes.c_ulonglong(0)
                k = ctypes.c_ulonglong(0)
                u = ctypes.c_ulonglong(0)
                if not k32.GetProcessTimes(h, ctypes.byref(c), ctypes.byref(e),
                                           ctypes.byref(k), ctypes.byref(u)):
                    return 0.0
                # FILETIME(1601 起 100ns) → Unix 秒
                return float(c.value) / 1e7 - 11644473600.0
            finally:
                k32.CloseHandle(h)
        with open("/proc/%d/stat" % pid, "rb") as f:
            raw = f.read().decode("utf-8", "replace")
        # comm 字段里可能有空格/括号：从最后一个 ')' 之后切
        fields = raw[raw.rindex(")") + 2:].split()
        starttime_ticks = float(fields[19])          # 启动后第 22 个字段（state 是第 3 个）
        btime = 0
        with open("/proc/stat", "rb") as f:
            for line in f.read().decode("utf-8", "replace").splitlines():
                if line.startswith("btime "):
                    btime = int(line.split()[1])
                    break
        return btime + starttime_ticks / float(os.sysconf("SC_CLK_TCK"))
    except Exception:
        return 0.0


def _same_process(pid, start_time):
    """watch 指向的「那个进程」是否仍然活着（防 pid 复用）。

    规则只在「能核实时」做比对；核实不了（拿不到启动时间）就退回纯存活判定，
    宁可多留一会儿，也不因为一次读不到时间就把正在用的服务关掉：
      - start_time > 0：当前启动时间与之相差 < 2s 才算同一个进程；
      - start_time == 0（认领时没给）：只有「当前进程比认领时刻更晚启动」才认定换人；
      - 认领时间未知（启动参数给的 pid）：纯存活判定。
    """
    if not _proc_alive(pid):
        return False
    start_time = float(start_time or 0)
    cur = _proc_start_time(pid)
    if cur <= 0:
        return True
    if start_time > 0:
        return abs(cur - start_time) < 2.0
    claimed_at = float(_watch.get("claimed_at") or 0)
    if claimed_at <= 0:
        return True
    return cur < claimed_at + 2.0


def _idle_exit_min(cfg):
    """空闲退出分钟数（service.idle_exit_min，缺省 45，0/负数 = 关掉空闲退出）。"""
    raw = (cfg or {}).get("service") or {}
    v = raw.get("idle_exit_min", None)
    if v is None:
        return DEFAULT_IDLE_EXIT_MIN
    try:
        v = float(v)
    except (TypeError, ValueError):
        return DEFAULT_IDLE_EXIT_MIN
    return v if v > 0 else 0.0


def _idle_sec(cfg, now=None):
    now = time.time() if now is None else now
    last = float(_state.get("last_busy_at") or 0) or float(_state.get("t0") or now)
    return max(0.0, now - last)


def watch_decision(cfg=None, now=None):
    """纯决策函数（便于单测）：(是否应退出, 原因)。

    只有「队列空 + 没有 in-flight + 没有租约」时才可能判退出；返回 True 之后
    watch_loop 还会先 _drain() 再动手，这里只是「该不该开始收尾」。
    """
    cfg = cfg or (_state.get("cfg") or {})
    now = time.time() if now is None else now
    busy = _queue_len() > 0 or int(_state.get("active") or 0) > 0
    leases = _lease_alive(now)
    if busy or leases:
        # 边界：从「忙/有租约」回到「空闲」的那一刻，把它记成空闲起点（长索引结束不会立刻被判死）
        if not _state.get("boundary_seen"):
            _state["boundary_seen"] = True
            _state["last_busy_at"] = now
        return (False, "busy")
    idle_min = _idle_exit_min(cfg)
    idle = _idle_sec(cfg, now)
    pid = int(_watch.get("pid") or 0)
    if pid <= 0 or _watch.get("disabled"):
        # 没有宿主可跟：只靠空闲退出，否则就是永久驻留
        if idle_min and idle >= idle_min * 60.0:
            return (True, "idle-timeout unbound(%.1fmin)" % (idle / 60.0))
        return (False, "unbound")
    if _same_process(pid, _watch.get("start_time")):
        _state["last_busy_at"] = now   # 有人在用的服务不按时间判死：只等「宿主死 + 空闲」
        return (False, "host-alive")
    why = "host-dead starttime-mismatch" if _proc_alive(pid) else "host-dead"
    since = now - float(_watch.get("claimed_at") or 0) if _watch.get("claimed_at") else 0.0
    if idle_min and idle >= idle_min * 60.0:
        return (True, "%s idle(%.1fmin)" % (why, idle / 60.0))
    if since >= WATCH_EXIT_DEADLINE_SEC:
        return (True, "%s %.0fs" % (why, since))
    return (False, why)


def _drain(grace):
    """等队列空 + 没有 in-flight 请求，最多 grace 秒；返回是否已清空。"""
    grace = max(0.0, float(grace or 0))
    deadline = time.time() + grace
    while True:
        if _queue_len() <= 0 and int(_state.get("active") or 0) <= 0:
            return True
        if time.time() >= deadline:
            return False
        time.sleep(0.2)


def watch_loop(cfg=None, server_holder=None):
    global _watch_should_exit_streak
    cfg = cfg or (_state.get("cfg") or {})
    grace = float((cfg.get("service") or {}).get("shutdown_grace_sec") or 30)
    while True:
        time.sleep(WATCH_POLL_SEC)
        try:
            should, reason = watch_decision(cfg)
            if not should:
                _watch_should_exit_streak = 0
                continue
            # 连判两次：中间只要又来了一次活动/租约（索引刚开始、宿主刚重启），立刻清零继续干活
            _watch_should_exit_streak += 1
            if _watch_should_exit_streak < WATCH_EXIT_POLLS:
                continue
            should, reason2 = watch_decision(cfg)
            if not should:
                _watch_should_exit_streak = 0
                continue
            print("[vecserve] 服务收尾（%s）：先等队列/in-flight 结束（最多 %.0fs）再关闭"
                  % (reason2, grace), flush=True)
            drained = _drain(grace)
            print("[vecserve] %s，服务关闭（优雅关闭 → os._exit 兜底）"
                  % ("队列/in-flight 已清空" if drained
                     else "等待超时（仍有 in-flight 请求），强制关闭"), flush=True)
            try:  # 卸模型再退，让任务管理器里的内存立刻下去（退出流程不再回包）
                _run_in_worker(_free_model, "rerank", timeout=30)
                _run_in_worker(_free_model, "embed", timeout=30)
            except Exception:
                pass
            srv = (server_holder or [None])[0]
            if srv is not None:
                try:
                    srv.shutdown()   # 让 serve_forever 正常返回，由 main 收尾
                    return
                except Exception:
                    pass
            os._exit(0)              # 兜底：没有 server 引用（单测/非常规启动）时直接退
        except Exception as e:
            print("[vecserve] watch error %s: %s" % (type(e).__name__, e), flush=True)


def start_watch(pid, cfg=None, server_holder=None, start_time=0.0):
    """设置/解除宿主绑定并确保看门狗线程在跑（幂等，看门狗线程在 main 里无条件启动）。

    pid<=0 = 解绑（索引进程接管完就解绑，别把服务锁死）。pid>0 同时记下：
      - claimed_at：认领时刻（旧调用方没给启动时间时，用它分辨 pid 有没有被复用）
      - start_time：宿主进程启动时间（给了就按它精确比对）
    """
    global _watch_thread_started
    pid = int(pid or 0)
    if pid > 0:
        _watch["pid"] = pid
        _watch["start_time"] = float(start_time or 0)
        _watch["claimed_at"] = time.time()
    else:
        _watch["pid"] = 0
        _watch["start_time"] = 0.0
        _watch["claimed_at"] = 0.0
    if not _watch_thread_started:
        _watch_thread_started = True
        threading.Thread(target=watch_loop, args=(cfg or _state.get("cfg"), server_holder),
                         name="vec-watch", daemon=True).start()
    return _watch["pid"]


def watch_claim(body):
    """处理 POST /watch：认领 / 让渡宿主绑定，返回给调用方的 JSON（便于自测）。

    pid>0 时可选带 start_time：
      - 带值：精确比对（0 表示无条件信任，测试/人工用）；
      - 不带：从 /health 的 host_pid_start 取不到时也允许认领，但只按「启动时间更晚才算」
        的兜底规则判定，且服务自身配置了 idle_exit_min —— 拿不到宿主启动时间也不会永久驻留。
    """
    body = body or {}
    pid = int(body.get("pid") or 0)
    if pid <= 0:
        start_watch(0)
        return {"ok": True, "watch_pid": 0, "watch_start_time": 0}
    if "start_time" in body:
        st = float(body.get("start_time") or 0)
    else:
        st = 0.0
    start_watch(pid, start_time=st)
    return {"ok": True, "watch_pid": _watch["pid"], "watch_start_time": _watch["start_time"]}


def _proc_alive(pid):
    """进程是否仍存活（Windows：OpenProcess + WaitForSingleObject）。"""
    pid = int(pid or 0)
    if pid <= 0:
        return False
    try:
        if os.name == "nt":
            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.OpenProcess.restype = ctypes.c_void_p
            k32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
            k32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
            k32.WaitForSingleObject.restype = ctypes.c_uint32
            k32.CloseHandle.argtypes = [ctypes.c_void_p]
            h = k32.OpenProcess(0x1000 | 0x00100000, False, pid)  # QUERY_LIMITED_INFORMATION | SYNCHRONIZE
            if not h:
                return False
            try:
                return int(k32.WaitForSingleObject(h, 0)) == 0x00000102  # WAIT_TIMEOUT → 还活着
            finally:
                k32.CloseHandle(h)
        os.kill(pid, 0)
        return True
    except Exception:
        return False


class IndexUpdating(RuntimeError):
    """索引正处于原子替换窗口或快照正在构建：给客户端可重试的 503。"""
    def __init__(self, message="索引正在更新，请重试"):
        super().__init__(message)
        self.code = "index_updating"
        self.retryable = True


class IndexMissing(RuntimeError):
    """V-01：四个索引文件全都不存在（从未建立索引/被外部整体移走）。终态，不可重试。"""
    def __init__(self, message="尚未建立索引，请先运行索引"):
        super().__init__(message)
        self.code = "no_index"
        self.retryable = False


class BadRequest(Exception):
    """V-08：畸形的请求体/字段类型 → HTTP 400（只带固定安全话术，绝不回显堆栈或路径）。"""
    def __init__(self, message="请求参数不合法", code="bad_request"):
        super().__init__(message)
        self.code = code


# 检索快照缓存：四个索引文件共同组成代际签名。加锁只保护下面的状态与通知；
# 构建快照、加载数组、查询向量推理、稠密/稀疏打分一律不持锁。
_SNAPSHOT_FILES = ("vectors", "meta", "tokens", "manifest")
_SNAPSHOT_BUILD_ATTEMPTS = 3
_snapshot_cond = threading.Condition(threading.Lock())
_snapshot = {"sig": None, "snap": None, "idx": None, "idx_sig": None,
             "building": None, "build_started": 0.0,
             # 3.2.1：正在使用已发布快照的 HTTP 搜索读者数（仅检索 handler 计入并释放）。
             # 换代重建前等它们读完，避免在途读者把旧快照拖进新一代构建的峰值。
             "readers": 0}
# 最近一次 lookup 使用的索引实现/配置，供无参 _snapshot_public_stats() 的单元测试
# 也能按真实磁盘签名判定 stale；HTTP 处理器始终显式传 cfg，不依赖这个提示。
_snapshot_disk = {"vs": None, "cfg": None}
_snapshot_fail = {"sig": None, "count": 0, "until": 0.0,
                  "last_error_type": None, "last_error_at": None}
_snapshot_stats = {"build_count": 0, "fallback_count": 0, "hit_count": 0, "miss_count": 0,
                   "last_build_ms": 0, "last_total_ms": 0, "last_timings": None,
                   "last_cache": None, "last_error_type": None, "last_error_at": None,
                   # 3.2.1：最近一次构建的阶段内存/时间/触发来源（诊断换代峰值）
                   "last_build_at": None, "last_build_trigger": None,
                   "last_build_rss_before_mb": None, "last_build_rss_after_load_mb": None,
                   "last_build_rss_after_mb": None, "last_build_seen_peak_mb": None,
                   "last_build_commit_before_mb": None, "last_build_commit_after_mb": None,
                   "last_build_trimmed": False, "last_build_reader_wait_ms": None,
                   "last_build_readers_left": None,
                   # 3.2.1：IndexUpdating（503）计数与最近一次原因（只记服务端固定话术，不含 query）
                   "updating_count": 0, "last_updating_at": None,
                   "last_updating_reason": None, "last_updating_ms": None,
                   # V-01：no_index（409）计数/最近时间，只记固定话术，不记录 query
                   "no_index_count": 0, "last_no_index_at": None,
                   "last_no_index_reason": None}
# 3.2.1：显式预热闸门。清失败冷却才可能重新触发昂贵构建；首次显式清除保留
# （设置页/测试的合法用法），短时间内的重复清除请求返回 429，避免被串行刷重建。
_warm_gate = {"last_cooldown_clear_mono": 0.0, "last_cooldown_clear_at": None,
              "reject_count": 0, "last_reject_at": None,
              "last_reject_mono_ts": None}
_fallback_sem = threading.Semaphore(2)
# 请求侧等待构建/回退名额的上限。默认必须明显小于自动召回 1.5–2s 的预算：
# 构建中的服务直接回 503 让调用方降级；冷启动首查由该请求自己持锁构建，不受此等待限制。
_SNAPSHOT_WAIT_DEFAULT_SEC = 1.0


def _snap_win_sec(cfg, key, default):
    try:
        val = ((cfg or {}).get("service") or {}).get(key)
        return max(0.0, float(default if val is None else val))
    except (TypeError, ValueError):
        return float(default)


def _index_sig(vs, cfg):
    """四文件 (mtime_ns, size) 共同签名；manifest 也必须在内（日期来自它）。"""
    p = vs.paths(cfg)
    out = []
    for key in _SNAPSHOT_FILES:
        st = os.stat(p[key])
        out.append((int(st.st_mtime_ns), int(st.st_size)))
    return tuple(out)


def _safe_index_sig(vs, cfg):
    try:
        return _index_sig(vs, cfg)
    except Exception:
        return None


def _index_file_state(vs, cfg):
    """只读 stat 判断四件套存在性：'missing' 全无 / 'partial' 只缺部分 / 'ok' 齐全 / 'unknown' 无法取路径。

    V-01：全无索引文件 = 从未建立（或被整体移走）的终态 IndexMissing；
    只缺一部分 = 写入者正在逐个原子替换的更新窗口，仍归可重试的 IndexUpdating。
    """
    try:
        p = vs.paths(cfg)
    except Exception:
        return "unknown"
    present = 0
    for key in _SNAPSHOT_FILES:
        try:
            os.stat(p[key])
            present += 1
        except FileNotFoundError:
            pass
        except (KeyError, TypeError):
            return "unknown"
        except OSError:
            # 存在但暂时不可读（权限/占用）：按存在处理，不能误判成从未建立索引。
            present += 1
    if present == 0:
        return "missing"
    if present < len(_SNAPSHOT_FILES):
        return "partial"
    return "ok"


def _index_missing_on_disk(vs, cfg):
    return _index_file_state(vs, cfg) == "missing"


def _drop_snapshot_refs():
    """索引整体缺失时丢掉内存里的旧快照引用（不碰 building/readers/fail 标记）。"""
    with _snapshot_cond:
        _snapshot.update(snap=None, sig=None, idx=None, idx_sig=None)
        _snapshot_cond.notify_all()


def _record_index_missing(exc=None):
    """V-01：把 409 no_index 计入 /stats.snapshot（只记固定话术，绝不记录 query）。"""
    try:
        now_wall = datetime.now().astimezone().isoformat(timespec="seconds")
        now_mono = time.monotonic()
        reason = str(exc) if exc is not None else "尚未建立索引，请先运行索引"
        with _snapshot_cond:
            _snapshot_stats["no_index_count"] = int(_snapshot_stats.get("no_index_count") or 0) + 1
            _snapshot_stats["last_no_index_at"] = now_wall
            _snapshot_stats["last_no_index_reason"] = reason[:160]
            last_log = float(_snapshot_stats.get("last_no_index_log_mono") or 0.0)
            do_log = last_log <= 0.0 or (now_mono - last_log) >= 5.0
            if do_log:
                _snapshot_stats["last_no_index_log_mono"] = now_mono
        if do_log:
            print("[vecserve] 409 no_index: %s" % reason[:160], flush=True)
    except Exception:
        pass


def _snapshot_public_stats(cfg=None, vs=None):
    """公开快照状态；ready 必须同时满足「内存有快照」且「签名等于当前磁盘四文件」。

    仅看内存 snap 会把磁盘已换代、尚未有人搜索的旧快照误报成 ready，预热调用方
    因而假完成。这里只读 stat，不触发构建；stale/updating 由客户端显式 POST warm。
    """
    if cfg is None:
        cfg = _snapshot_disk.get("cfg")
    if vs is None:
        vs = _snapshot_disk.get("vs")
    if vs is None and cfg is not None:
        vs = _vindex()
    cur_sig = _safe_index_sig(vs, cfg) if (cfg is not None and vs is not None) else None
    # V-01：missing_index 只表示四件套全无；部分缺失/更新中仍为 False（走 updating/503）。
    missing_idx = _index_missing_on_disk(vs, cfg) if (cfg is not None and vs is not None) else False
    with _snapshot_cond:
        st = dict(_snapshot_stats)
        st["last_timings"] = dict(st["last_timings"]) if st.get("last_timings") else None
        st["supported"] = True
        st["missing_index"] = bool(missing_idx)
        st.setdefault("no_index_count", 0)
        st.setdefault("last_no_index_at", None)
        st.setdefault("last_no_index_reason", None)
        st["warm_reject_count"] = int(_warm_gate.get("reject_count") or 0)
        st["last_warm_reject_at"] = _warm_gate.get("last_reject_at")
        st["cooldown_clears"] = int(_warm_gate.get("clear_count") or 0)
        st["last_cooldown_clear_at"] = _warm_gate.get("last_cooldown_clear_at")
        fail_type = _snapshot_fail.get("last_error_type")
        fail_sig = _snapshot_fail.get("sig")
        if _snapshot.get("building") is not None:
            st["state"] = "building"
        elif fail_type and (cfg is None or fail_sig == cur_sig):
            # 同一代际失败时旧快照不可再用：先报 fallback/error，不能显示 ready。
            # 已知 cfg 但四文件暂时 stat 不到（cur_sig=None）不算同一代际失败，走 updating/empty。
            st["state"] = "fallback" if time.monotonic() < _snapshot_fail["until"] else "error"
        elif _snapshot.get("snap") is not None:
            if cur_sig is None:
                st["state"] = "updating"
            elif _snapshot.get("sig") != cur_sig:
                st["state"] = "stale"
            else:
                st["state"] = "ready"
        elif fail_type and cur_sig is not None and fail_sig != cur_sig:
            # 旧代际失败冷却不阻塞新代际：磁盘已更新，等待显式预热。
            st["state"] = "stale"
        else:
            st["state"] = "empty"
        return st


def _record_search_info(info, total_ms):
    keys = ("ms_snapshot_build", "ms_sparse_score", "ms_embed_query",
            "ms_embed_queue_infer", "ms_dense_score", "ms_fusion")
    timings = {k: info.get(k) for k in keys}
    with _snapshot_cond:
        _snapshot_stats["last_total_ms"] = int(total_ms)
        _snapshot_stats["last_timings"] = timings
        _snapshot_stats["last_cache"] = info.get("snapshot_cache")


def _record_snapshot_updating(exc, elapsed_ms=None):
    """3.2.1：把 503 IndexUpdating 计入 /stats.snapshot（只记固定原因，不记 query）。

    last_error_type 仍只表示真实构建失败；这里用独立计数，避免把「正在构建/
    正在更新」误报成失败。日志做 5 秒节流，防止并发首查刷屏。
    """
    try:
        now_wall = datetime.now().astimezone().isoformat(timespec="seconds")
        now_mono = time.monotonic()
        with _snapshot_cond:
            _snapshot_stats["updating_count"] = int(_snapshot_stats.get("updating_count") or 0) + 1
            _snapshot_stats["last_updating_at"] = now_wall
            _snapshot_stats["last_updating_reason"] = str(exc)[:160]
            if elapsed_ms is not None:
                _snapshot_stats["last_updating_ms"] = int(round(elapsed_ms))
            last_log = float(_snapshot_stats.get("last_updating_log_mono") or 0.0)
            do_log = last_log <= 0.0 or (now_mono - last_log) >= 5.0
            if do_log:
                _snapshot_stats["last_updating_log_mono"] = now_mono
        if do_log:
            print("[vecserve] 503 index_updating: %s" % str(exc)[:160], flush=True)
    except Exception:
        pass


def _mark_snapshot_failed(cfg, base_sig, exc, idx=None, idx_valid=False):
    now_mono = time.monotonic()
    now_iso = datetime.now().astimezone().isoformat(timespec="seconds")
    with _snapshot_cond:
        same = _snapshot_fail.get("sig") == base_sig
        count = (int(_snapshot_fail.get("count") or 0) + 1) if same else 1
        base = _snap_win_sec(cfg, "snapshot_retry_cooldown_sec", 30.0)
        cooldown = min(300.0, base * (2 ** max(0, count - 1))) if base > 0 else 0.0
        _snapshot_fail.update(sig=base_sig, count=count, until=now_mono + cooldown,
                              last_error_type=type(exc).__name__, last_error_at=now_iso)
        _snapshot_stats["last_error_type"] = type(exc).__name__
        _snapshot_stats["last_error_at"] = now_iso
        # 失败代际绝不保留旧快照引用；在途读者早已各自持有局部引用，不受影响。
        if idx_valid and idx is not None:
            _snapshot.update(idx=idx, idx_sig=base_sig, snap=None, sig=None)
        else:
            _snapshot.update(idx=None, idx_sig=None, snap=None, sig=None)
        _snapshot["building"] = None
        _snapshot_cond.notify_all()


def _acquire_fallback(idx, build_ms, deadline):
    if idx is None:
        raise IndexUpdating("检索快照不可用，请稍后重试")
    remain = max(0.05, deadline - time.monotonic())
    if not _fallback_sem.acquire(timeout=remain):
        raise IndexUpdating("检索回退通道繁忙，请重试")
    with _snapshot_cond:
        _snapshot_stats["fallback_count"] += 1
    return {"snapshot": False, "idx": idx, "state": "fallback",
            "build_ms": float(build_ms or 0.0), "fallback_acquired": True}


def _build_snapshot(vs, cfg, claimed_sig, trigger=None, trim_before=False):
    """单飞持有者调用：S0→加载→S1→读 manifest/构建→S2，全部相等才发布。

    成功发布返回 state=miss；构建抛异常（含 MemoryError）且 idx 已通过校验时，
    记录该代际失败并返回 fallback（调用方仍会用同一份已验证数组跑旧 BM25）。
    写入中/混代（S 不相等）重试 3 次仍失败则抛 IndexUpdating，不发布半成品。
    3.2.1：分配新索引前先 gc；构建前后采样 RSS/commit 写入 snapshot 统计，用于复盘
    换代峰值。可选 service.snapshot_rebuild_trim=true 时才 EmptyWorkingSet：实测它只把
    工作集页换出（RSS 变低但 commit 不降、重建变慢），默认不做，避免指标好看而实际没省。
    """
    t_build = time.perf_counter()
    base_sig = claimed_sig
    idx = None
    idx_valid = False
    last_exc = None
    ws_before, _peak_before, commit_before = _mem_snapshot()
    ws_after_load = None
    ws_after = ws_before
    commit_after = commit_before
    seen_peak_mb = ws_before or 0.0
    trimmed = False
    # 先释放上一代快照释放后的空闲堆页，再开始加载新索引；否则旧页仍占着工作集，
    # 新分配又叠上来，换代峰值会接近「稳态 + 整份新索引/新快照」。只做一次，重试不重复清。
    try:
        import gc
        _state["stage"] = "snapshot_gc"
        gc.collect()
        allow_trim = bool(((cfg or {}).get("service") or {}).get("snapshot_rebuild_trim", False))
        if trim_before and allow_trim:
            _state["stage"] = "snapshot_trim"
            # V-05：只有真的执行了平台 trim（Windows）才记 trimmed；POSIX 返回 False，不假装释放。
            trimmed = bool(_trim_working_set())
    except Exception:
        pass
    # 每次尝试的中间产物都显式置空；尤其 S2 才发现换代时，旧 snap 不能随局部变量
    # 拖进下一轮构建，否则新快照与上一张快照叠加，工作集峰值会无谓翻倍。
    snap = None
    manifest = None

    def _give_up_building():
        with _snapshot_cond:
            _snapshot["building"] = None
            _snapshot_cond.notify_all()
        _state["stage"] = "idle"

    for _attempt in range(_SNAPSHOT_BUILD_ATTEMPTS):
        cur0 = _safe_index_sig(vs, cfg)
        if cur0 is None:
            state0 = _index_file_state(vs, cfg)
            _give_up_building()
            if state0 == "missing":
                # V-01：构建中四文件被整体移走/删除 → 终态 no_index，而不是无限 503。
                _drop_snapshot_refs()
                raise IndexMissing()
            raise IndexUpdating("索引文件不完整或正在写入，请重试")
        if cur0 != base_sig:
            base_sig = cur0
        idx = None
        idx_valid = False
        snap = None
        manifest = None
        try:
            _state["stage"] = "snapshot_load"
            try:
                idx = vs.load_index(cfg, serving=True)
            except TypeError:
                # 兼容只实现 load_index(cfg) 的测试替身/旧实现。
                idx = vs.load_index(cfg)
            ws_after_load, _p1, _c1 = _mem_snapshot()
            if ws_after_load is not None:
                seen_peak_mb = max(seen_peak_mb, ws_after_load)
            s1 = _safe_index_sig(vs, cfg)
            if s1 != base_sig:
                last_exc = "load_changed"
                idx = None
                idx_valid = False
                time.sleep(0.08)
                continue
            idx_valid = True
            p = vs.paths(cfg)
            with open(p["manifest"], encoding="utf-8") as f:
                manifest = json.load(f)
            s1b = _safe_index_sig(vs, cfg)
            if s1b != base_sig:
                last_exc = "manifest_changed"
                idx = None
                idx_valid = False
                manifest = None
                time.sleep(0.08)
                continue
            _state["stage"] = "snapshot_build"
            snap = vs.SparseSnapshot(idx, manifest)
            s2 = _safe_index_sig(vs, cfg)
            if s2 != base_sig:
                last_exc = "build_changed"
                snap = None
                idx = None
                idx_valid = False
                manifest = None
                time.sleep(0.08)
                continue
            build_ms = (time.perf_counter() - t_build) * 1000.0
            ws_after, peak_after, commit_after = _mem_snapshot()
            if ws_after is not None:
                seen_peak_mb = max(seen_peak_mb, ws_after)
            # 快照已成为主检索路径：原始 tokens 字符串表只供旧 BM25 使用，发布后即释放。
            # 保留 meta/vectors 供稠密检索与命中组装；若下一代构建失败，_build_snapshot
            # 会重新 load_index 并用完整的已验证 idx 走回退（不会拿这里缺 ch 的 idx）。
            try:
                idx["ch"] = None
                # emb（索引时用于生成向量的原文）和 hash 只在构建/增量索引时用，常驻检索
                # 已由 vectors + 快照接管；保留它们会白占数十 MB 工作集。
                for _m in idx.get("meta") or ():
                    if isinstance(_m, dict):
                        _m.pop("emb", None)
                        _m.pop("hash", None)
            except Exception:
                pass
            with _snapshot_cond:
                _snapshot.update(sig=base_sig, snap=snap, idx=idx, idx_sig=base_sig, building=None)
                # 构建恢复：无论是否同一代际，失败计数/冷却/失败代际标记都清零。
                # 复核二轮 L1：若保留 sig=base_sig，成功后的普通 warm 会被误当成“清冷却”。
                _snapshot_fail.update(sig=None, count=0, until=0.0,
                                      last_error_type=None, last_error_at=None)
                _snapshot_stats["build_count"] += 1
                _snapshot_stats["miss_count"] += 1
                _snapshot_stats["last_build_ms"] = int(round(build_ms))
                _snapshot_stats.update(
                    last_build_at=datetime.now().astimezone().isoformat(timespec="seconds"),
                    last_build_trigger=trigger or "unknown",
                    last_build_rss_before_mb=ws_before,
                    last_build_rss_after_load_mb=ws_after_load,
                    last_build_rss_after_mb=ws_after,
                    last_build_seen_peak_mb=round(seen_peak_mb, 1),
                    last_build_peak_ws_mb=peak_after,
                    last_build_commit_before_mb=commit_before,
                    last_build_commit_after_mb=commit_after,
                    last_build_trimmed=bool(trimmed),
                )
                _snapshot_cond.notify_all()
            _state["stage"] = "idle"
            return {"snapshot": snap, "idx": idx, "state": "miss",
                    "build_ms": build_ms, "fallback_acquired": False}
        except Exception as exc:
            cur_after = _safe_index_sig(vs, cfg)
            if cur_after is not None and cur_after != base_sig:
                # 读到一半索引换代：丢弃本次半成品，按新代际重试（仍不发布任何旧/混合数据）。
                base_sig = cur_after
                last_exc = exc
                snap = None
                idx = None
                idx_valid = False
                manifest = None
                time.sleep(0.08)
                continue
            if cur_after is None:
                # V-01：读的过程中索引被整体移走 → 终态 no_index；只缺部分仍按更新中 503。
                state_after = _index_file_state(vs, cfg)
                if state_after == "missing":
                    _give_up_building()
                    _drop_snapshot_refs()
                    raise IndexMissing()
                if state_after == "partial":
                    _give_up_building()
                    raise IndexUpdating("索引文件不完整或正在写入，请重试")
            # 同一代际下构建失败：有已验证 idx 时进入回退并清理半成品；否则让 handler 按 500 处理。
            build_ms = (time.perf_counter() - t_build) * 1000.0
            _mark_snapshot_failed(cfg, base_sig, exc, idx=idx, idx_valid=idx_valid)
            _state["stage"] = "idle"
            if idx_valid and idx is not None:
                return {"snapshot": False, "idx": idx, "state": "fallback",
                        "build_ms": build_ms, "fallback_acquired": False}
            raise

    _give_up_building()
    raise IndexUpdating("索引文件在写入或代际不一致（重试 3 次仍失败），请重试")


def _release_snapshot_reader():
    """3.2.1：HTTP 搜索读完快照后释放读者计数，唤醒等待排空的换代构建。"""
    with _snapshot_cond:
        cur = int(_snapshot.get("readers") or 0)
        if cur > 0:
            _snapshot["readers"] = cur - 1
        if int(_snapshot.get("readers") or 0) <= 0:
            _snapshot_cond.notify_all()


def _snapshot_lookup(vs, cfg, trigger=None, reader=False):
    """取当前代际的只读快照；必要时单飞构建/回退旧 BM25。返回带 release 标记的结果。"""
    _snapshot_disk.update(vs=vs, cfg=cfg)
    deadline = time.monotonic() + max(0.1, _snap_win_sec(cfg, "snapshot_wait_sec", _SNAPSHOT_WAIT_DEFAULT_SEC))
    while True:
        try:
            s0 = _index_sig(vs, cfg)
        except OSError:
            # V-01：四个索引文件全无 → 从未建立/被整体移走（终态 no_index，409 不可重试）；
            # 只缺一部分 → 写入者正在逐个原子替换的更新窗口（仍 IndexUpdating 503 可重试）。
            if _index_missing_on_disk(vs, cfg):
                _drop_snapshot_refs()
                raise IndexMissing()
            raise IndexUpdating("索引文件正在更新，请稍后重试")
        build = False
        had_old = False
        fb_idx = None
        with _snapshot_cond:
            now = time.monotonic()
            if _snapshot.get("sig") == s0 and _snapshot.get("snap") is not None:
                _snapshot_stats["hit_count"] += 1
                if reader:
                    _snapshot["readers"] = int(_snapshot.get("readers") or 0) + 1
                return {"snapshot": _snapshot["snap"], "idx": _snapshot["idx"],
                        "state": "hit", "build_ms": 0.0, "fallback_acquired": False,
                        "reader": bool(reader)}
            if _snapshot.get("building") is not None:
                remain = deadline - now
                if remain <= 0:
                    raise IndexUpdating("检索快照仍在构建，请重试")
                _snapshot_cond.wait(min(remain, _WAIT_POLL))
                continue
            if _snapshot_fail.get("sig") == s0 and now < _snapshot_fail["until"]:
                if _snapshot.get("idx") is not None and _snapshot.get("idx_sig") == s0:
                    fb_idx = _snapshot["idx"]
                else:
                    # 同代际失败冷却：没有通过校验的数组可用，不能每个请求都重试昂贵/OOM 构建。
                    raise IndexUpdating("检索快照构建失败，冷却中，请稍后重试")
            else:
                _snapshot["building"] = s0
                _snapshot["build_started"] = now
                build = True
        if build:
            # 3.2.1：先等在途 HTTP 搜索读者读完旧快照，再释放全局旧引用并分配新索引。
            # 否则并发首查时旧快照被读者局部变量拖住，新旧并存会把换代峰值推高数百 MB。
            wait0 = time.monotonic()
            wait_limit = _snap_win_sec(cfg, "snapshot_rebuild_reader_wait_sec", 2.0)
            with _snapshot_cond:
                while int(_snapshot.get("readers") or 0) > 0:
                    left = wait_limit - (time.monotonic() - wait0)
                    if left <= 0:
                        break
                    _snapshot_cond.wait(min(left, 0.05))
                readers_left = int(_snapshot.get("readers") or 0)
                waited_ms = (time.monotonic() - wait0) * 1000.0
                had_old = bool(_snapshot.get("snap") is not None or _snapshot.get("idx") is not None)
                # 现在没有（或已超时仍只剩极少数）读者；释放全局旧引用，旧快照随即释放。
                # 注意不重置 readers：若超时仍有旧读者在跑，保留计数，等它们各自释放，
                # 避免把之后新读者的计数误减掉。
                _snapshot.update(snap=None, sig=None, idx=None, idx_sig=None)
                _snapshot_stats["last_build_reader_wait_ms"] = int(round(waited_ms))
                _snapshot_stats["last_build_readers_left"] = readers_left
            trig = trigger or ("rebuild" if had_old else "cold")
            try:
                res = _build_snapshot(vs, cfg, s0, trigger=trig, trim_before=had_old)
            finally:
                _state["stage"] = "idle"
            if res.get("state") == "fallback":
                return _acquire_fallback(res.get("idx"), res.get("build_ms"), deadline)
            if reader and res.get("snapshot"):
                with _snapshot_cond:
                    _snapshot["readers"] = int(_snapshot.get("readers") or 0) + 1
                res["reader"] = True
            return res
        return _acquire_fallback(fb_idx, 0.0, deadline)


def _warm_snapshot_worker(cfg, trigger="startup_warm"):
    """模型就绪后顺带预建当前索引快照；失败只记日志，不影响 /health 与模型就绪。"""
    try:
        wait_until = time.time() + float((cfg.get("service") or {}).get("start_timeout_sec") or 90)
        while _state.get("embed") is None:
            if time.time() > wait_until:
                return
            time.sleep(0.25)
        try:
            res = _snapshot_lookup(_vindex(), cfg, trigger=trigger)
        except TypeError as _kw_err:
            if "unexpected keyword argument" not in str(_kw_err):
                raise
            res = _snapshot_lookup(_vindex(), cfg)
        if res.get("fallback_acquired"):
            _fallback_sem.release()
        print("[vecserve] 检索快照预热完成 state=%s build_ms=%s"
              % (res.get("state"), int(round(res.get("build_ms") or 0))), flush=True)
    except IndexMissing as e:
        # V-01：无索引时启动后台 warm 只打一行普通日志后退出，不重试、不空转。
        print("[vecserve] 检索快照预热跳过：%s" % str(e)[:160], flush=True)
    except Exception as e:
        print("[vecserve] 检索快照预热失败（%s: %s）"
              % (type(e).__name__, str(e)[:160]), flush=True)


def _warm_snapshot_explicit(cfg):
    """显式预热（POST /snapshot/warm）：若在失败冷却且当前无构建，允许用户主动提前重试。

    3.2.1：速率闸门在 handler 里先判（重复清冷却返回 429）；此处保留首次/合法
    清除行为，兼容既有设置页与回归测试。
    """
    with _snapshot_cond:
        if _snapshot.get("building") is None:
            _snapshot_fail["until"] = 0.0
    _warm_snapshot_worker(cfg, trigger="api_warm")


_vindex_mod = [None]


def _vindex():
    """检索逻辑复用 vindex.py，与 CLI 保持同一实现，避免两套代码分叉。"""
    if _vindex_mod[0] is None:
        import vindex as _v
        _vindex_mod[0] = _v
    return _vindex_mod[0]


# ---- SEC-03：本机 token 鉴权 -------------------------------------------------
# 为什么：原先 _guard() 只拦浏览器（Host/Origin/Sec-Fetch-Site），本机任意进程仍能
# POST /shutdown（改服务生死归属）、/watch、/search（读全部记忆命中）、/embed（占满队列）。
# 现在改为「除 GET /health 外都要带 token」：
#   token 来源（优先级）：
#     1) 环境变量 VECTOR_MEMORY_TOKEN —— 只读，不写盘（临时实例/不想留文件时用）；
#     2) <data_dir>/service.token —— 不存在则生成 secrets.token_hex(24) 写入（尽量 0o600）。
#   配置 service.auth === false 时整条关闭（启动打一行 warning）。
#   **不打印 token 明文**：日志只说来源和路径。
# 兼容：老服务 + 新客户端 OK（老服务不认这个头）；**新服务 + 老客户端 401，必须同时升级**。
TOKEN_HEADER = "X-Vector-Token"
TOKEN_FILE_NAME = "service.token"
TOKEN_ENV = "VECTOR_MEMORY_TOKEN"


def auth_enabled(cfg):
    """配置开关：service.auth 缺省开；只有显式 false 才关（字符串 "false"/"0" 也认）。"""
    v = ((cfg or {}).get("service") or {}).get("auth", True)
    if isinstance(v, str):
        return v.strip().lower() not in ("false", "0", "no", "off")
    return v is not False and v is not None


def _acl_harden_disabled():
    return str(os.environ.get("VECTOR_MEMORY_SKIP_ACL_HARDEN") or "").strip().lower() in ("1", "true", "yes", "on")


def _harden_acl_enabled(cfg):
    """service.harden_acl 缺省开；只显式 false/0/no/off 关闭（测试或特殊部署可关）。"""
    v = ((cfg or {}).get("service") or {}).get("harden_acl", True)
    if isinstance(v, str):
        return v.strip().lower() not in ("false", "0", "no", "off")
    return v is not False


# 3.2.1：常见宽主体（SID 与系统语言无关）。/remove:g 逐个撤销其显式授权，
# /inheritance:r 撤销全部继承 ACE；不能枚举并撤销任意“自定义本地账户/组”的显式授权，
# 因此 README 只承诺“移除继承与这些常见宽主体”，不承诺目录上没有其他自定义显式 ACE。
_WIDE_ACL_SIDS = ("*S-1-1-0", "*S-1-5-2", "*S-1-5-3", "*S-1-5-4", "*S-1-5-6",
                  "*S-1-5-7", "*S-1-5-11", "*S-1-5-19", "*S-1-5-20",
                  "*S-1-5-32-545", "*S-1-5-32-546", "*S-1-15-2-1", "*S-1-15-2-2")


def _acl_hardening_requested(cfg=None):
    """env 总开关优先；给了 cfg 时同时尊重 service.harden_acl=false。"""
    if _acl_harden_disabled():
        return False
    return cfg is None or _harden_acl_enabled(cfg)


def _harden_private_acl(path, is_dir=False, timeout=None, cfg=None):
    """3.2.1：收紧 token/数据目录 ACL（Windows icacls；POSIX chmod）。

    为什么：os.chmod(0o600) 在 Windows 上不改 ACL；旧实现让 Authenticated Users /
    Users（含本机沙箱账户）能直接读 service.token 和记忆索引。做法：
      /inheritance:r 去掉从父目录继承的全部 ACE；
      /grant:r 授予当前用户、SYSTEM、Administrators（SID 不受系统语言影响）；
      /remove:g 撤销 _WIDE_ACL_SIDS 中常见宽主体的显式授权；
      目录先收紧根，再让已有子对象 /reset 为只继承根的新 ACL：子对象上的全部显式 ACE
      （包括自定义账户、显式收紧或 deny ACE）都会被替换为根继承集合，因此只应对专用
      data_dir 使用；盘根与当前用户主目录会被拒绝，共享目录/含重解析点的目录由使用者避免。
    不承诺撤销根目录上任意其他自定义本地账户/组的显式授权；失败不阻断服务，由调用方打 WARNING。
    service.harden_acl=false 或 VECTOR_MEMORY_SKIP_ACL_HARDEN=1 时完全不改 ACL。
    """
    if not path or not os.path.exists(path):
        return False
    if not _acl_hardening_requested(cfg):
        return False
    if is_dir:
        try:
            norm = os.path.normcase(os.path.abspath(path))
            _drive, tail = os.path.splitdrive(norm)
            home = os.path.normcase(os.path.abspath(os.path.expanduser("~")))
            if not tail.strip("\\/") or norm == home:
                return False
        except Exception:
            return False
    if os.name != "nt":
        try:
            if is_dir:
                for root, dirs, files in os.walk(path, followlinks=False):
                    os.chmod(root, 0o700)
                    for d in dirs:
                        p = os.path.join(root, d)
                        if not os.path.islink(p):
                            os.chmod(p, 0o700)
                    for f in files:
                        p = os.path.join(root, f)
                        if not os.path.islink(p):
                            os.chmod(p, 0o600)
            else:
                os.chmod(path, 0o600)
            return True
        except Exception:
            return False
    try:
        user = (str(os.environ.get("USERDOMAIN") or "") + "\\" + str(os.environ.get("USERNAME") or "")).strip("\\")
        if not user:
            import getpass
            user = getpass.getuser()
        if timeout is None:
            timeout = 60.0 if is_dir else 20.0
        perms = "(OI)(CI)(F)" if is_dir else "(F)"
        icacls = shutil.which("icacls") or "icacls"
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        args = [icacls, path, "/inheritance:r", "/grant:r",
                "*S-1-5-18:" + perms, "*S-1-5-32-544:" + perms, user + ":" + perms,
                "/remove:g", *_WIDE_ACL_SIDS]
        cp = subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout, creationflags=flags)
        if cp.returncode != 0:
            return False
        if not is_dir:
            return True
        # 关键：不能把 /T 与 /grant:r 直接合用（实测会把子文件 ACL 清空导致当前用户也读不了）。
        # 根已收紧后，让已有子对象 /reset 为“只继承根的新 ACL”：子目录/子文件上的显式宽 ACE
        # 与自定义主体一并被替换为根继承来的安全集合，单条 icacls 递归完成。
        try:
            cp2 = subprocess.run([icacls, os.path.join(path, "*"), "/T", "/C", "/Q", "/reset"],
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 timeout=max(float(timeout), 60.0), creationflags=flags)
            return cp2.returncode == 0
        except subprocess.TimeoutExpired:
            return False
    except Exception:
        return False


def resolve_token(cfg):
    """返回 (token, source)。token 为空串 = 没拿到（放行并告警）。"""
    env = os.environ.get(TOKEN_ENV)
    if env is not None and env.strip():
        return env.strip(), "env:" + TOKEN_ENV
    data_dir = str(((cfg or {}).get("data_dir") or "")).strip()
    if not data_dir:
        return "", "no-data_dir"
    path = os.path.join(data_dir, TOKEN_FILE_NAME)
    try:
        if os.path.exists(path):
            with io.open(path, "r", encoding="utf-8") as f:
                tok = (f.read() or "").strip()
            if tok:
                if _acl_hardening_requested(cfg) and not _harden_private_acl(path, is_dir=False, cfg=cfg):
                    print("[vecserve] WARNING token 文件 ACL 收紧未成功（继续使用现有权限）：%s" % path, flush=True)
                return tok, "file"
        # 不存在（或内容为空）：生成一份。独占创建 → 两个实例同时启动不会互相覆盖。
        os.makedirs(data_dir, exist_ok=True)
        tok = secrets.token_hex(24)
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
            try:
                os.write(fd, tok.encode("ascii"))
            finally:
                os.close(fd)
        except FileExistsError:  # 别人先写了：用他写的那个
            with io.open(path, "r", encoding="utf-8") as f:
                tok = (f.read() or "").strip()
        try:  # POSIX 上 chmod 0o600；Windows 上由 _harden_private_acl 用 icacls 收紧
            os.chmod(path, 0o600)
        except Exception:
            pass
        if _acl_hardening_requested(cfg) and not _harden_private_acl(path, is_dir=False, cfg=cfg):
            print("[vecserve] WARNING token 文件 ACL 收紧未成功（继续使用现有权限）：%s" % path, flush=True)
        return tok or "", "file"
    except Exception as e:
        print("[vecserve] 读取 token 文件失败（%s: %s）" % (type(e).__name__, e), flush=True)
        return "", "error"


_auth = {"enabled": False, "token": "", "source": "-"}


def setup_token_auth(cfg):
    """main() 启动时调一次：决定开关、取 token、打一行来源说明（不含明文）。"""
    _auth["enabled"] = bool(auth_enabled(cfg))
    _auth["token"] = ""
    _auth["source"] = "-"
    if not _auth["enabled"]:
        print("[vecserve] WARNING token 鉴权已关闭（service.auth=false）：本机任何进程都能调 "
              "/shutdown /watch /search /embed，仅建议临时调试用", flush=True)
        return False
    tok, source = resolve_token(cfg)
    _auth["token"] = tok
    _auth["source"] = source
    if not tok:
        print("[vecserve] WARNING 没拿到 token（%s）：本次放行所有端点，等同 service.auth=false。"
              "请检查 data_dir 可写，或设 %s" % (source, TOKEN_ENV), flush=True)
        return False
    path = os.path.join(str(cfg.get("data_dir") or ""), TOKEN_FILE_NAME)
    print("[vecserve] token 鉴权已开启（%s：%s），除 GET /health 外所有端点需 header %s"
          % (source, path if source == "file" else TOKEN_ENV, TOKEN_HEADER), flush=True)
    # 3.2.1：启动时修复存量 ACL（token 文件在 resolve_token 里已收紧；这里顺手收紧
    # data_dir 并让子文件继承，覆盖记忆索引/转录等同样敏感的数据）。env token 模式
    # 不动数据目录；service.harden_acl=false 或 VECTOR_MEMORY_SKIP_ACL_HARDEN=1 可关闭。
    data_dir = str(cfg.get("data_dir") or "").strip()
    if source == "file" and data_dir and _acl_hardening_requested(cfg):
        if _harden_private_acl(data_dir, is_dir=True, cfg=cfg):
            print("[vecserve] 数据目录 ACL 已收紧（去除继承与常见宽主体显式授权，保留当前用户/SYSTEM/Administrators）：%s" % data_dir, flush=True)
        else:
            print("[vecserve] WARNING 数据目录 ACL 收紧未成功（继续启动，其他功能不受影响）：%s" % data_dir, flush=True)
    return True


def token_ok(given):
    """常量时间比较；token 不可用（放行模式）时恒真。"""
    want = _auth.get("token") or ""
    if not _auth.get("enabled") or not want:
        return True
    return hmac.compare_digest(str(given or "").encode("utf-8"), want.encode("utf-8"))



def _host_name(value):
    v = str(value or "").strip().lower()
    if not v:
        return ""
    if v.startswith("["):
        return v.split("]")[0].strip("[]")
    return v.split(":")[0].strip("[]")


def _is_loopback_name(name):
    return name in {"127.0.0.1", "127.0.0.2", "localhost", "::1"} or name.startswith("127.")


def _allow_origin(cfg, origin):
    """浏览器跨站请求必带 Origin：只放行回环来源（审计 SEC-01）。"""
    # 缺 Origin = 本机非浏览器客户端（CLI / 脚本），放行；
    # 但 Origin: null 是「不透明来源」（sandbox iframe / file:// 页面），不能当本机客户端放行。
    if origin == "null":
        return False
    if not origin:
        return True
    try:
        from urllib.parse import urlparse

        host = _host_name(urlparse(origin).hostname)
    except Exception:
        return False
    if _is_loopback_name(host):
        return True
    service = cfg.get("service") or {}
    bind = _host_name(service.get("host", "127.0.0.1"))
    return bool(host and host == bind and service.get("allow_remote"))


def _validate_search_body(body):
    """V-07/V-08：/search 顶层与关键字段类型校验，非法统一抛 BadRequest(400)。

    保留旧兼容：src/srcs 为空值（None/''/[]）仍表示不过滤，由调用处 srcs or None 归一；
    k/rerank 的数值宽容交给 vindex.search，其 ValueError 在 handler 内映射 400。
    """
    if not isinstance(body, dict):
        raise BadRequest("请求体必须是 JSON 对象")
    query = body.get("query")
    if query is None:
        query = ""
    elif not isinstance(query, str):
        raise BadRequest("query 必须是字符串")
    src = body.get("src")
    if src is not None and not isinstance(src, str):
        raise BadRequest("src 必须是字符串或 null")
    srcs = body.get("srcs")
    if srcs is not None:
        if isinstance(srcs, str):
            srcs = [x for x in srcs.split(",") if x]
        elif isinstance(srcs, list):
            if any(not isinstance(x, str) for x in srcs):
                raise BadRequest("srcs 数组中的每一项都必须是字符串")
        else:
            raise BadRequest("srcs 必须是字符串、字符串数组或 null")
    k = body.get("k")
    if k is not None and (isinstance(k, bool) or not isinstance(k, (int, float, str))):
        raise BadRequest("k 必须是数字")
    # JSON 的 1e309 / Infinity 会解析成非有限 float；int(inf) 抛 OverflowError，不能漏成 500。
    if isinstance(k, float) and not math.isfinite(k):
        raise BadRequest("k 必须是有限数字")
    rerank = body.get("rerank")
    if rerank is not None and not isinstance(rerank, bool):
        raise BadRequest("rerank 必须是布尔值")
    return query, k, rerank, src, srcs


def _max_connections(cfg):
    """V-08：service.max_connections，缺省/非法回落 64，clamp 到 1..1024。"""
    raw = ((cfg or {}).get("service") or {}).get("max_connections", 64)
    if raw is None:
        return 64
    try:
        if isinstance(raw, bool):
            raise TypeError("bool")
        val = int(raw)
    except (TypeError, ValueError):
        return 64
    return max(1, min(1024, val))


# V-08：显式最大并发连接上限 + 单实例绑定语义。
class _SingleInstanceHTTPServer(ThreadingHTTPServer):
    """Windows 必须关闭 SO_REUSEADDR 防双实例抢答；POSIX 允许复用 TIME_WAIT。

    每个连接在进入处理前非阻塞抢一个信号量名额；抢不到立刻短回 503 JSON 并关闭，
    不无限起线程。线程结束（process_request_thread finally）必释放名额。
    """
    allow_reuse_address = (os.name != "nt")
    # socketserver 默认 listen backlog 只有 5；20 路裸 HTTP 同时握手时，Windows
    # 会在 accept 队列溢出时直接重置连接（客户端只看到 fetch failed）。
    request_queue_size = 256

    def __init__(self, server_address, RequestHandlerClass, max_connections=64, **kwargs):
        try:
            if isinstance(max_connections, bool):
                raise TypeError("bool")
            mc = int(max_connections)
        except (TypeError, ValueError):
            mc = 64
        self._max_connections = max(1, min(1024, mc))
        self._conn_slots = threading.BoundedSemaphore(self._max_connections)
        super().__init__(server_address, RequestHandlerClass, **kwargs)

    def process_request(self, request, client_address):
        if not self._conn_slots.acquire(blocking=False):
            self._reject_over_limit(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self._release_conn_slot()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._release_conn_slot()

    def _release_conn_slot(self):
        try:
            self._conn_slots.release()
        except ValueError:
            pass

    def _reject_over_limit(self, request):
        """超限：短回 503 JSON 并关闭（先半关写端、轻排空已到字节，避免 RST 吞掉响应）。"""
        body = json.dumps({"ok": False, "error": "服务繁忙，连接数已达上限，请稍后重试",
                           "code": "too_many_connections", "retryable": True},
                          ensure_ascii=False).encode("utf-8")
        try:
            request.sendall(b"HTTP/1.1 503 Service Unavailable\r\n"
                            b"Content-Type: application/json; charset=utf-8\r\n"
                            b"Connection: close\r\n"
                            b"Content-Length: " + str(len(body)).encode("ascii") + b"\r\n\r\n" + body)
        except Exception:
            pass
        try:
            request.shutdown(socket.SHUT_WR)
        except Exception:
            pass
        try:
            request.settimeout(0.05)
            for _ in range(4):
                if not request.recv(4096):
                    break
        except Exception:
            pass
        try:
            self.shutdown_request(request)
        except Exception:
            pass


def make_handler(cfg, server_holder):

    from http.server import BaseHTTPRequestHandler

    class BodyTooLarge(Exception):
        pass

    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        # 防止慢速客户端长期占着连接（ThreadingHTTPServer 每个连接一个线程）
        timeout = 300
        MAX_BODY = 32 * 1024 * 1024

        def log_message(self, fmt, *args):
            pass

        def handle(self):
            # 客户端中途断开（健康轮询超时、被 kill 的 CLI）会在写响应时抛 ConnectionResetError，
            # 那只是对端没了，不是服务故障。吞掉，免得日志被 62+ 条 Traceback 淹没。
            with _conn_stat_lock:
                _state["active_connections"] = int(_state.get("active_connections") or 0) + 1
            try:
                super().handle()
            except (ConnectionError, OSError):
                self.close_connection = True
            finally:
                with _conn_stat_lock:
                    _state["active_connections"] = max(0, int(_state.get("active_connections") or 0) - 1)

        def _guard(self):
            """只接受本机程序的请求。

            审计 SEC-01/SEC-02：以前任何能发 HTTP 的本机程序（包括浏览器里的网页）
            都能调 /shutdown、读到 /search 的全部记忆。这里用 Host + Origin 拦住
            DNS rebinding 和网页跨站请求。
            """
            service = cfg.get("service") or {}
            host = _host_name(self.headers.get("Host"))
            bind = _host_name(service.get("host", "127.0.0.1"))
            host_ok = _is_loopback_name(host) or (host == bind and bool(service.get("allow_remote")))
            if not host_ok:
                self.close_connection = True
                self._send({"error": "forbidden host"}, 403)
                return False
            if (self.headers.get("Sec-Fetch-Site") or "").strip().lower() == "cross-site":
                self.close_connection = True
                self._send({"error": "cross-site request rejected"}, 403)
                return False
            if not _allow_origin(cfg, self.headers.get("Origin")):
                self.close_connection = True
                self._send({"error": "forbidden origin"}, 403)
                return False
            return True

        def _send(self, obj, code=200):
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            try:
                self.send_response(code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                if self.close_connection:
                    self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)
            except (ConnectionError, OSError):
                self.close_connection = True

        def _body(self):
            # V-08：Content-Length 非整数/负数/重复冲突 → 400；过大 → 413；空 body 仍按 {} 兼容；
            # 非法 UTF-8/JSON/非对象顶层 → 400。所有错误只回固定安全话术，不带异常细节/路径/堆栈。
            vals = self.headers.get_all("Content-Length")
            if not vals:
                n = 0
            else:
                nums = []
                for raw in vals:
                    s = str(raw).strip()
                    if s == "":
                        nums.append(0)
                        continue
                    if not s.isascii() or not s.isdigit():
                        self.close_connection = True
                        raise BadRequest("Content-Length 不合法")
                    nums.append(int(s))
                if len(set(nums)) != 1:
                    self.close_connection = True
                    raise BadRequest("Content-Length 不合法")
                n = nums[0]
            if n > self.MAX_BODY:
                self.close_connection = True
                raise BodyTooLarge("请求体太大（%d 字节，上限 %d）" % (n, self.MAX_BODY))
            if n <= 0:
                return {}
            try:
                raw = self.rfile.read(n)
            except (OSError, ValueError):
                self.close_connection = True
                raise BadRequest("请求体读取失败")
            if len(raw) != n:
                self.close_connection = True
                raise BadRequest("请求体不完整")
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError:
                self.close_connection = True
                raise BadRequest("请求体不是合法的 UTF-8 JSON")
            try:
                body = json.loads(text)
            except ValueError:
                self.close_connection = True
                raise BadRequest("请求体不是合法的 JSON")
            if not isinstance(body, dict):
                self.close_connection = True
                raise BadRequest("请求体必须是 JSON 对象")
            return body

        def _auth_guard(self):
            """SEC-03：除 GET /health 外的端点都要 X-Vector-Token。

            GET /health 保持免鉴权：插件靠它判「服务在不在、要不要拉起」，它也不返回任何
            记忆内容；开关状态放在它的 auth 字段里，方便诊断。
            """
            if token_ok(self.headers.get(TOKEN_HEADER)):
                return True
            self.close_connection = True
            self._send({"error": "unauthorized"}, 401)
            return False

        def do_GET(self):
            if not self._guard():
                return
            if not self.path.startswith("/health") and not self._auth_guard():
                return
            if self.path.startswith("/health"):
                ws, peak, commit = _mem_snapshot()
                self._send({"ok": True, "embed": _state["embed"] is not None,
                            "rerank": _state["rerank"] is not None,
                            "embed_error": _state["embed_err"], "rerank_error": _state["rerank_err"],
                            "model": os.path.basename(cfg["models"]["embed"]), "dim": _state["dim"],
                            "rss_mb": ws, "uptime_s": int(time.time() - _state["t0"]),
                            "last_req_age_s": (round(time.time() - _state["last_req_at"], 1) if _state["last_req_at"] else None),
                            # SEC-03：鉴权是否生效（true = 除 /health 外都要 X-Vector-Token）
                            "auth": bool(_auth.get("enabled") and _auth.get("token")),
                            "watch_pid": _watch["pid"],
                            # M1-watchpid：认领时把 host_pid_start 原样回传即可精确识别宿主；
                            # watchdog / no_watch 让调用方一眼看出这个实例会不会被宿主带走。
                            "host_pid_start": _watch["start_time"],
                            "watch_claimed_at": _watch["claimed_at"],
                            "watch_disabled": bool(_watch.get("disabled")),
                            "idle_exit_min": _idle_exit_min(cfg),
                            "last_busy_age_s": (round(_idle_sec(cfg), 1) if _state.get("t0") else None),
                            # R1：worker 线程是否活着 / 队列里积压多少（插件可据此判定要不要重启）
                            "worker_alive": _worker_alive(), "queue_len": _queue_len(),
                            # S-P1：实例身份。多实例并存时靠 service_pid 分辨是谁在答，
                            # started_at 与 uptime_s 同基准点（ISO8601 本地时间）。
                            "service_pid": os.getpid(), "started_at": started_at_iso(),
                            # SVC：内存护栏/优雅关闭相关的可观测字段
                            "peak_ws_mb": peak, "commit_mb": commit, "active": _state.get("active") or 0,
                            "index_leases": _lease_alive(),
                            "mem_reclaims": _state.get("mem_reclaims") or 0,
                            "last_mem_event": _state.get("last_mem_event"),
                            "token_budget": int((cfg.get("embed") or {}).get("token_budget")
                                                or DEFAULT_TOKEN_BUDGET),
                            "max_text_tokens": int((cfg.get("embed") or {}).get("max_text_tokens")
                                                   or DEFAULT_MAX_TEXT_TOKENS),
                            "embed_splits": _state.get("embed_splits") or 0,
                            "embed_truncated": _state.get("embed_truncated") or 0})
            elif self.path.startswith("/stats"):
                ws, peak, commit = _mem_snapshot()
                self._send({"calls": _state["calls"], "last_ms": _state["last_ms"],
                            "rss_mb": ws, "peak_ws_mb": peak, "commit_mb": commit, "dim": _state["dim"],
                            "peak_ws_observed_mb": _state.get("peak_ws_tracked_mb") or peak,
                            "peak_ws_observed_at": _state.get("peak_ws_observed_at"),
                            "peak_ws_observed_stage": _state.get("peak_ws_observed_stage"),
                            "embed_ready": _state["embed"] is not None, "rerank_ready": _state["rerank"] is not None,
                            "unload_count": _state.get("unload_count") or 0,
                            "last_unload_at": _state.get("last_unload_at"),
                            "trims": _state.get("trims") or 0, "last_trim_at": _state.get("last_trim_at"),
                            "mem_reclaims": _state.get("mem_reclaims") or 0,
                            "last_mem_event": _state.get("last_mem_event"),
                            "active": _state.get("active") or 0, "index_leases": _lease_alive(),
                            "embed_splits": _state.get("embed_splits") or 0,
                            "embed_truncated": _state.get("embed_truncated") or 0,
                            "snapshot": _snapshot_public_stats(cfg),
                            # V-08：当前处理中连接数 / 配置上限（只在 /stats；/health 键集严格不变）
                            "active_connections": int(_state.get("active_connections") or 0),
                            "max_connections": int((getattr(server_holder[0] if isinstance(server_holder, (list, tuple)) and server_holder else None, "_max_connections", 0) or 0) or _max_connections(cfg)),
                            # S-P1：与 /health 同名同义的实例身份字段（既有键名一个没动）
                            "service_pid": os.getpid(), "started_at": started_at_iso()})
            else:
                self._send({"error": "not found"}, 404)

        def do_POST(self):
            if not self._guard():
                return
            if not self._auth_guard():
                return
            t_req0 = time.perf_counter()
            try:
                body = self._body()
                t = time.time()
                _state["last_req_at"] = t
                if self.path.startswith("/embed"):
                    texts = body.get("texts", [])
                    if texts is None:
                        texts = []
                    if not isinstance(texts, list) or any(not isinstance(x, str) for x in texts):
                        raise BadRequest("texts 必须是字符串数组")
                    kind = body.get("kind", "document")
                    if kind is None:
                        kind = "document"
                    if not isinstance(kind, str):
                        raise BadRequest("kind 必须是字符串")
                    # 3.3.0（同步 3.2.1 生产热修）：索引 CLI 的批量请求带 bulk=true，跳过分片
                    # 恢复批量编码吞吐；仅在布尔 True 时用新关键字调用，未带该字段的旧请求/
                    # 旧测试替身保持原三参调用形状（do_embed(cfg, texts, kind)）。
                    if body.get("bulk") is True:
                        v, q_ms, i_ms = do_embed(cfg, texts, kind, bulk=True)
                    else:
                        v, q_ms, i_ms = do_embed(cfg, texts, kind)
                    ms = int((time.time() - t) * 1000)
                    _state["calls"] += 1; _state["last_ms"] = ms
                    self._send({"vectors": v.tolist(), "dim": int(v.shape[1]) if v.size else 0,
                                "ms": ms, "queue_ms": q_ms, "infer_ms": i_ms})
                elif self.path.startswith("/rerank"):
                    rq = body.get("query")
                    if not isinstance(rq, str):
                        raise BadRequest("query 必须是字符串")
                    rdocs = body.get("docs", [])
                    if rdocs is None:
                        rdocs = []
                    if not isinstance(rdocs, list) or any(not isinstance(x, str) for x in rdocs):
                        raise BadRequest("docs 必须是字符串数组")
                    s, q_ms, i_ms = do_rerank(cfg, rq, rdocs)
                    ms = int((time.time() - t) * 1000)
                    _state["calls"] += 1; _state["last_ms"] = ms
                    self._send({"scores": s, "ms": ms, "queue_ms": q_ms, "infer_ms": i_ms})
                elif self.path.startswith("/snapshot/warm"):
                    # 只触发后台预热，不在 HTTP 请求里阻塞完整构建（接口返回 202）。
                    # V-01：四件套全无 → 终态 409 no_index（优先于 embed/冷却/429，不建线程不清冷却）；
                    # 只缺部分 → 写入者替换窗口，仍 503 index_updating（可重试，不建线程不清冷却）。
                    vs_warm = _vindex()
                    state_warm = _index_file_state(vs_warm, cfg)
                    if state_warm == "missing":
                        raise IndexMissing()
                    if state_warm == "partial":
                        raise IndexUpdating("索引文件正在更新，请稍后重试")
                    if _state["embed"] is None:
                        raise IndexUpdating("模型尚未就绪，暂时不能预热检索快照")
                    now_mono = time.monotonic()
                    now_wall = datetime.now().astimezone().isoformat(timespec="seconds")
                    cur_sig = _safe_index_sig(vs_warm, cfg)
                    started = True
                    reject_sec = None
                    with _snapshot_cond:
                        if _snapshot.get("building") is not None:
                            # 已有单飞构建在跑：不再起新线程空等/重复触发。
                            started = False
                        else:
                            # 复核低-1：只要存在失败标记（冷却中/自然过期/旧代际），
                            # 这次显式 warm 都算一次“清冷却”并记 last_cooldown_clear_mono。
                            # 这样自然过期后马上又失败时，下一次在 30 秒内会被 429，
                            # 不能借“过期”连续放行两次昂贵重建。无失败记录的普通预热不受此限。
                            fail_until = float(_snapshot_fail.get("until") or 0.0)
                            fail_sig = _snapshot_fail.get("sig")
                            fail_count = int(_snapshot_fail.get("count") or 0)
                            # 旧代际的失败冷却不拦新代际（cur_sig 已知且不同则忽略旧标记）。
                            # L1：只认真正的失败记录（count>0 或 until>0）；成功后 count/until/sig 均清零。
                            has_fail_marker = ((fail_count > 0) or (fail_until > 0.0)) and (cur_sig is None or fail_sig == cur_sig)
                            if has_fail_marker:
                                gap = _snap_win_sec(cfg, "snapshot_warm_cooldown_clear_min_sec", 30.0)
                                last_clear = float(_warm_gate.get("last_cooldown_clear_mono") or 0.0)
                                if gap > 0 and last_clear > 0 and (now_mono - last_clear) < gap:
                                    _warm_gate["reject_count"] = int(_warm_gate.get("reject_count") or 0) + 1
                                    _warm_gate["last_reject_at"] = now_wall
                                    _warm_gate["last_reject_mono_ts"] = now_mono
                                    reject_sec = gap - (now_mono - last_clear)
                                    started = False
                                else:
                                    _warm_gate["last_cooldown_clear_mono"] = now_mono
                                    _warm_gate["last_cooldown_clear_at"] = now_wall
                                    _warm_gate["clear_count"] = int(_warm_gate.get("clear_count") or 0) + 1
                    if reject_sec is not None:
                        self._send({"ok": False, "started": False, "code": "warm_rate_limited",
                                    "error": "检索快照预热请求过于频繁，请稍后重试",
                                    "retry_after_ms": int(max(0.0, reject_sec) * 1000),
                                    "snapshot": _snapshot_public_stats(cfg)}, 429)
                    else:
                        if started:
                            threading.Thread(target=_warm_snapshot_explicit, args=(cfg,),
                                             name="vec-snapshot-warm", daemon=True).start()
                        self._send({"ok": True, "started": bool(started),
                                    "snapshot": _snapshot_public_stats(cfg)}, 202)
                elif self.path.startswith("/search"):
                    # 常驻进程内直接检索：快照缓存/单飞构建只在这里接线，打分与融合复用 vindex.search。
                    t_req = time.perf_counter()
                    query_s, k_v, rerank_v, src_v, srcs_v = _validate_search_body(body)
                    vs = _vindex()
                    look = None
                    try:
                        try:
                            look = _snapshot_lookup(vs, cfg, trigger="search", reader=True)
                        except TypeError as _kw_err:
                            # 兼容旧签名测试替身/旧实现（只接受 (vs, cfg)）：不吞真实内部 TypeError。
                            if "unexpected keyword argument" not in str(_kw_err):
                                raise
                            look = _snapshot_lookup(vs, cfg)
                        try:
                            res = vs.search(cfg, query_s,
                                            k=k_v,
                                            use_rerank=rerank_v,
                                            src=src_v,
                                            srcs=srcs_v or None,
                                            verbose=False,
                                            idx=look["idx"], snapshot=look["snapshot"],
                                            in_service=True)
                        except (ValueError, OverflowError):
                            # vindex 对歧义 label / 非法 src/srcs 取值抛 ValueError、极端数值可能 OverflowError：客户端参数错 → 400。
                            raise BadRequest("检索参数不合法：src/srcs 取值或类型无效，或源标签存在歧义")
                    finally:
                        if look is not None and look.get("fallback_acquired"):
                            _fallback_sem.release()
                        if look is not None and look.get("reader"):
                            _release_snapshot_reader()
                    total_ms = int(round((time.perf_counter() - t_req) * 1000))
                    _state["calls"] += 1; _state["last_ms"] = total_ms
                    # vindex.search 返回 (hits, info) 元组
                    if isinstance(res, tuple) and len(res) == 2:
                        hits, info = res[0], dict(res[1] or {})
                    elif isinstance(res, dict):
                        hits, info = res.get("hits", []), dict(res.get("info") or {})
                    else:
                        hits, info = list(res or []), {}
                    # info.ms 保持旧含义（打分/融合/重排）；ms_server_total 才覆盖 handler 入口到响应组装，
                    # 不把签名核对、快照查找与冷构建藏在计时盲区。
                    info["snapshot_cache"] = look.get("state") if look else "fallback"
                    info["ms_snapshot_build"] = (int(round(look.get("build_ms") or 0))
                                                 if look and look.get("state") == "miss" else 0)
                    info["ms_server_total"] = total_ms
                    info.setdefault("ms", total_ms)
                    _record_search_info(info, total_ms)
                    # 回显请求参数，调用方据此确认服务端真的用了这次 query/k（不一致就回退 CLI）
                    self._send({"hits": list(hits), "info": info,
                                "query": str(body.get("query") or ""), "k": body.get("k")})
                elif self.path.startswith("/lease/release"):
                    tok = body.get("token")
                    self._send({"ok": _lease_drop(tok), "token": tok, "leases": _lease_alive()})
                elif self.path.startswith("/lease"):
                    raw_sec = body.get("sec")
                    if raw_sec is not None and (isinstance(raw_sec, bool) or not isinstance(raw_sec, (int, float, str))):
                        raise BadRequest("sec 必须是数字")
                    try:
                        sec = float(raw_sec or 300)
                    except ValueError:
                        raise BadRequest("sec 必须是数字")
                    tok = _lease_add(sec)
                    self._send({"ok": True, "token": tok, "sec": sec, "leases": _lease_alive()})
                elif self.path.startswith("/watch"):
                    # M1-watchpid：认领/让渡宿主绑定，用「确切进程」防 pid 复用误杀。
                    #   pid>0 + start_time：认领（插件从 /health 的 host_pid_start 取到原值再回传）
                    #   pid>0 不带 start_time：兼容旧调用方（无启动时间可验 → 按「启动时间更晚才算」
                    #                          的兜底规则防误杀，见 watch_claim）；
                    #                        显式 start_time=0 = 无条件信任（测试/人工用）
                    #   pid<=0：解除绑定（索引进程临时接管后必须能解绑）
                    self._send(watch_claim(body))
                elif self.path.startswith("/shutdown"):
                    # SEC-03：以前直接 srv.shutdown()，排队/推理中的请求会被硬切。现在先回包，
                    # 再后台走和 watch_loop 同一套收尾：_drain(grace) → srv.shutdown()，
                    # 超时（或没有 server 引用）兜底 os._exit。
                    grace = _shutdown_grace(cfg)
                    self._send({"ok": True, "grace_sec": grace})
                    threading.Thread(target=_graceful_exit, args=(cfg, server_holder, grace),
                                     name="vec-shutdown", daemon=True).start()
                else:
                    self._send({"error": "not found"}, 404)
            except BadRequest as e:
                self.close_connection = True
                self._send({"ok": False, "error": str(e), "code": getattr(e, "code", "bad_request")}, 400)
            except BodyTooLarge as e:
                self.close_connection = True
                self._send({"ok": False, "error": str(e), "code": "payload_too_large"}, 413)
            except IndexMissing as e:
                _record_index_missing(e)
                self._send({"ok": False, "started": False, "code": "no_index", "retryable": False,
                            "error": str(e), "snapshot": _snapshot_public_stats(cfg)}, 409)
            except IndexUpdating as e:
                _record_snapshot_updating(e, (time.perf_counter() - t_req0) * 1000.0)
                self._send({"error": str(e), "code": "index_updating", "retryable": True}, 503)
            except Exception as e:
                self._send({"error": "%s: %s" % (type(e).__name__, e)}, 500)

    return H


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default=os.path.join(SKILL_DIR, "config.json"))
    ap.add_argument("--watch-pid", type=int, default=0, help="宿主产物 PID；宿主退出后本服务自动关闭")
    ap.add_argument("--no-watch", action="store_true",
                    help="不绑定宿主进程（CLI/索引常驻模式：别的宿主退出不影响本服务）")
    ap.add_argument("--watch-start-time", type=float, default=0.0, dest="watch_start_time",
                    help="宿主进程启动时间（Unix 秒）：精确识别「同一个宿主」，防 pid 被复用后误判")
    args = ap.parse_args()
    cfg = json.load(open(args.config, encoding="utf-8"))
    _state["cfg"] = cfg
    setup_token_auth(cfg)   # SEC-03：token 鉴权（service.auth=false 关闭）
    holder = [None]
    if args.no_watch:
        _watch["disabled"] = True
        print("[vecserve] --no-watch：不跟随宿主生命周期（索引/CLI 常驻模式），只靠空闲退出回收", flush=True)
    # 看门狗线程常驻：即使启动时没有 watch pid，之后 /watch 也能随时认领/解绑
    start_watch(args.watch_pid, cfg, holder, start_time=args.watch_start_time)

    import torch
    nth = int(cfg["service"].get("threads") or 12)
    torch.set_num_threads(max(1, min(nth, 32)))
    # 先把常驻推理线程建好：之后所有 torch 并行区都只在这一个线程里进，
    # torch/OpenMP 线程池因此只存在一份（不再按请求各长一套）。
    _ensure_worker()

    host = str(cfg["service"].get("host", "127.0.0.1"))
    port = int(cfg["service"].get("port", 8479))

    # 安全护栏：默认只允许回环地址。改成 0.0.0.0 之类的对外地址会让本机记忆
    # 暴露到局域网，必须由用户在配置里显式写 service.allow_remote=true 才放行。
    loopback = {"127.0.0.1", "localhost", "::1", "127.0.0.2"}
    if host not in loopback and not cfg["service"].get("allow_remote"):
        print(
            "[vecserve] 拒绝绑定 %s：这会把本地记忆暴露到网络。"
            "确实需要时，在 config.json 的 service 里加 \"allow_remote\": true。" % host,
            file=sys.stderr,
            flush=True,
        )
        raise SystemExit(2)

    # 单实例护栏（S-P1）。Windows 的 SO_REUSEADDR 语义和 Linux 不一样：它不是
    # SO_REUSEPORT，而是允许第二个进程把已被占用的端口再绑一次（结果两份进程抢答、
    # 谁拿到连接看运气）。http.server.HTTPServer 默认 allow_reuse_address = 1，
    # 于是「同一份 config 起第二个 vecserve」也会老老实实打印 listening，实测 /stats
    # 被两个 pid 分别回答（calls/rss 来回跳）。这里显式关掉：第二个实例 bind 直接
    # 拿到 WinError 10048，我们写清原因并非 0 退出，绝不静默进入 listening。
    # 注意：holder 只创建一次（早于 start_watch），这里必须复用同一个列表——
    # 否则看门狗永远拿不到 srv，优雅关闭会退化成 os._exit。
    # 3.3：_SingleInstanceHTTPServer 提升到模块级，便于隔离测试；Windows 仍 False，
    # POSIX 允许复用 TIME_WAIT；同时按 service.max_connections（默认 64）限流并发连接。
    try:
        srv = _SingleInstanceHTTPServer((host, port), make_handler(cfg, holder),
                                        max_connections=_max_connections(cfg))
    except OSError as e:
        winerr = getattr(e, "winerror", None)
        msg = ("[vecserve] 端口 %d 已被占用（可能已有 vecserve 在跑），本实例退出（%s%s）"
               % (port, ("WinError %s: " % winerr) if winerr else "", e))
        print(msg, flush=True)
        print(msg, file=sys.stderr, flush=True)
        sys.exit(1)
    holder[0] = srv
    print("[vecserve] listening %s:%d pid=%d" % (host, port, os.getpid()), flush=True)
    # 预热：往常驻 worker 队列里排一条加载任务（模型加载也在 worker 线程上做，
    # torch 线程池因此只长在它身上）；健康检查在就绪前返回 embed:false。
    _submit(get_embed, cfg)
    threading.Thread(target=reclaim_loop, args=(cfg,), daemon=True).start()
    if (cfg.get("service") or {}).get("prewarm", True) is not False:
        threading.Thread(target=_warm_snapshot_worker, args=(cfg,),
                         name="vec-snapshot-warm", daemon=True).start()
    try:
        srv.serve_forever()
    finally:
        srv.server_close()
        # 兜底：正常关闭路径是 watch_loop → srv.shutdown()（队列/in-flight 已清空），
        # 这里只保证进程一定结束，不让解释器退出时的 atexit / 悬空线程把进程挂住。
        print("[vecserve] 服务已退出 pid=%d" % os.getpid(), flush=True)
        os._exit(0)


if __name__ == "__main__":
    main()
