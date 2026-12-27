# -*- coding: utf-8 -*-
"""vector-memory 核心库

职责：
  1. 增量索引：把 memory/*.md、harness-project/**/*.md 切成 chunk，走本地 embedding 服务算向量，
     按 mtime+大小 增量更新，内容哈希缓存向量（改名/移动不重算）。
  2. 混合检索：BM25（中文按 字+双字 切分）+ 向量余弦 → RRF 融合 → 可选 Qwen3-Reranker 重排。
  3. 服务管理：按需拉起 / 复用本地 HTTP 服务（vecserve.py），不常驻也能用。

依赖：只用标准库 + numpy（CLI 侧）。真正的模型推理在 vecserve.py（另一个 python 环境）里。
"""
import os, sys, json, re, glob, time, math, hashlib, struct, zlib, threading, socket, subprocess, urllib.request, urllib.error, codecs, fnmatch
from collections import Counter

import numpy as np

SKILL_DIR = os.path.dirname(os.path.abspath(__file__))
CFG_PATH = os.path.join(SKILL_DIR, "config.json")


# ---------------------------------------------------------------- config
# 最近一次真正加载的配置文件（含 --config 传入的）。拉服务/读日志都要用它，
# 否则「自定义配置 + 独立端口」会退化成主配置的 8479。
_LOADED_CFG_PATH = CFG_PATH


def load_config(path=None):
    global _LOADED_CFG_PATH
    p = os.path.abspath(path or CFG_PATH)
    if not os.path.exists(p):
        # 显式 --config 指到不存在的文件：照旧让 open() 抛（调用方自己传错路径要能看出来）。
        # 只有「默认路径缺 config.json」才走兜底：脱敏后的仓库不再入库 config.json，
        # 先拿同目录的 config.example.json 当只读默认；再没有就给一条中文可读错误，
        # 而不是让后面 cfg["data_dir"] 抛裸 KeyError（审计 P1-④）。
        if path is not None or not _config_fallback_allowed():
            with open(p, encoding="utf-8") as f:
                cfg = json.load(f)
            _LOADED_CFG_PATH = p
            return cfg
        ex = os.path.join(os.path.dirname(p), "config.example.json")
        if os.path.exists(ex):
            try:
                with open(ex, encoding="utf-8") as f:
                    cfg = json.load(f)
                _LOADED_CFG_PATH = ex
                print("[vec] 未找到 %s，改用同目录 config.example.json（只读默认，"
                      "请按本机情况复制成 config.json）" % os.path.basename(p))
                return cfg
            except Exception as e:
                raise RuntimeError(
                    "找不到 config.json，且 config.example.json 读不了（%s）。"
                    "请把同目录 config.example.json 复制为 config.json 并按本机填写"
                    "（data_dir / models / python），或由插件生成" % e)
        raise RuntimeError(
            "找不到 config.json：请把同目录 config.example.json 复制为 config.json "
            "并按本机填写（data_dir / models / python），或由插件生成")
    with open(p, encoding="utf-8") as f:
        cfg = json.load(f)
    _LOADED_CFG_PATH = p
    return cfg


def _config_fallback_allowed():
    """默认路径缺 config.json 时才允许回落 example；测试/诊断可用 VINDEX_NO_CONFIG_FALLBACK=1 关掉。"""
    return not (os.environ.get("VINDEX_NO_CONFIG_FALLBACK") or "").strip()


def paths(cfg):
    d = cfg["data_dir"]
    out = {
        "root": d,
        "dir": os.path.join(d, "index"),
        "vectors": os.path.join(d, "index", "vectors.npy"),
        "meta": os.path.join(d, "index", "meta.jsonl"),
        "manifest": os.path.join(d, "index", "manifest.json"),
        "tokens": os.path.join(d, "index", "tokens.json"),
        "embcache": os.path.join(d, "index", "embcache.npz"),
        # 断点续算日志（S1-1）：append-only 的「sha1 -> 向量」流水，被杀了下次接着算。
        "journal": os.path.join(d, "index", "embed.journal"),
        "log": os.path.join(d, "logs", "serve.log"),
        "pid": os.path.join(d, "serve.pid"),
    }
    os.makedirs(out["dir"], exist_ok=True)
    os.makedirs(os.path.dirname(out["log"]), exist_ok=True)
    return out


def sha1(text):
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:20]


# ---------------------------------------------------------------- service
def base_url(cfg):
    s = cfg["service"]
    return "http://%s:%d" % (s.get("host", "127.0.0.1"), int(s.get("port", 8479)))


# SEC-03：服务 token（<data_dir>/service.token）——除 /health 外所有端点都要求 header X-Vector-Token。
# 读不到就不带 header：老服务不校验（多带无害），新服务会 401（显式失败，不静默降级）。
_TOKEN_CACHE = {}


def _token_for(cfg):
    try:
        d = str((cfg or {}).get("data_dir") or "").strip()
        if not d:
            return ""
        if d in _TOKEN_CACHE:
            return _TOKEN_CACHE[d]
        p = os.path.join(d, "service.token")
        tok = ""
        if os.path.exists(p):
            with open(p, "r", encoding="utf-8") as fh:
                tok = fh.read().strip()
        # 只缓存非空 token：新机器首次索引时服务可能刚启动、token 文件尚未写出，
        # 若把空值缓存下来，后续所有请求都会 401（drill 实战首跑即失败）。
        if tok:
            _TOKEN_CACHE[d] = tok
        return tok
    except Exception:
        return ""


def _post(url, payload, timeout=300, token=""):
    data = json.dumps(payload).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if token:
        headers["X-Vector-Token"] = str(token)
    req = urllib.request.Request(url, data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def _get(url, timeout=2.0, token=""):
    req = urllib.request.Request(url)
    if token:
        req.add_header("X-Vector-Token", str(token))
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def _health_timeout(default=5.0):
    """健康检查超时：默认 5s（旧 1.5s 在服务加载模型/忙时太容易误判成「没起」），
    可用环境变量 VINDEX_HEALTH_TIMEOUT 覆盖（秒，非法值回落默认）。"""
    raw = os.environ.get("VINDEX_HEALTH_TIMEOUT") or ""
    try:
        v = float(raw)
        return v if v > 0 else default
    except (TypeError, ValueError):
        return default


def health(cfg, timeout=None):
    if timeout is None:
        timeout = _health_timeout()
    try:
        return _get(base_url(cfg) + "/health", timeout=timeout, token=_token_for(cfg))
    except Exception:
        return None


def _port_in_use(cfg, timeout=0.4):
    """TCP 层能不能连上（只判「端口有东西在听」，不做 HTTP 请求、不碰业务接口）。"""
    s = cfg["service"]
    host = str(s.get("host", "127.0.0.1"))
    port = int(s.get("port", 8479))
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _service_warn(cfg, msg):
    """服务管理类告警：追加到 data_dir/logs/serve.log 并写 stderr，绝不抛异常。"""
    line = "%s [vec] WARNING %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg)
    try:
        lp = paths(cfg)["log"]
        os.makedirs(os.path.dirname(lp), exist_ok=True)
        with open(lp, "a", encoding="utf-8", errors="replace") as f:
            f.write(line)
    except Exception:
        pass
    try:
        sys.stderr.write(line)
        sys.stderr.flush()
    except Exception:
        pass


# SVC-②：索引进程的运行模式。CLI/索引比宿主活得久（生产里一轮索引几分钟到几十分钟），
# 服务不能因为「无关宿主退出」把索引请求砍掉。进索引模式后 ensure_service 不再认领
# 任何 watch pid，拉起的服务带 --no-watch（不跟随宿主生命周期）。
_INDEX_MODE = {"on": False, "pid": 0}


def _spawn_service(cfg, watch_pid=None, no_watch=False):
    if _port_in_use(cfg):
        # 端口上已经有东西在听：宁可不起，也不要在同一端口上起第二个实例
        # （两个 vecserve 抢端口只会互相踢，还会各自建索引、抢同一把锁）。
        port = int(cfg["service"].get("port", 8479))
        _service_warn(cfg, "端口 %d 已被占用（TCP 可连），不再启动第二个实例；"
                           "确认该端口上的进程，或改 config.json 的 service.port" % port)
        raise RuntimeError("服务端口 %d 已被占用，拒绝启动第二个实例（详见 logs/serve.log）" % port)
    py = cfg["python"]
    if not os.path.exists(py):
        raise RuntimeError("找不到 python 解释器：%s（改 config.json 的 python 字段）" % py)
    flags = 0
    if os.name == "nt":
        # NO_WINDOW | NEW_PROCESS_GROUP：静默启动，不弹控制台窗口。
        # 注意：不要加 DETACHED_PROCESS——实测它会绕过 NO_WINDOW，
        # 让 Windows Terminal 给子进程开一个可见黑窗；父进程退出后子进程
        # 本来就会继续存活（Windows 不会级联杀子进程），不需要 DETACHED。
        flags = 0x08000000 | 0x00000200
    p = paths(cfg)
    cmd = [py, os.path.join(SKILL_DIR, "vecserve.py"), "--config", _LOADED_CFG_PATH]
    if watch_pid:
        cmd += ["--watch-pid", str(int(watch_pid))]
        st = _proc_start_time(int(watch_pid))
        if st > 0:
            # 认领需要「确切的进程」：argv 里多一个 pid 不会变老，pid 会被系统复用。
            cmd += ["--watch-start-time", "%.3f" % st]
    elif no_watch:
        cmd += ["--no-watch"]
    with open(p["log"], "ab") as lf:
        return subprocess.Popen(
            cmd,
            stdout=lf, stderr=lf, stdin=subprocess.DEVNULL,
            creationflags=flags, close_fds=True, cwd=SKILL_DIR,
        )


def _log_tail(cfg, limit=1200):
    try:
        with open(paths(cfg)["log"], "r", encoding="utf-8", errors="replace") as f:
            data = f.read()
        return data[-limit:].strip()
    except Exception:
        return "(暂无日志)"


def _watch_service(cfg, watch_pid):
    """让已在运行的服务认领宿主 PID（幂等；失败不影响检索）。

    M1-watchpid：认领时带上本进程的启动时间，服务据此区分「同一个宿主」与「pid 被系统
    复用给了别的进程」。拿不到启动时间就不带（服务按兜底规则处理，不会因此永久驻留）。
    返回服务回包（顺便好用来自测），失败返回 None。
    """
    try:
        payload = {"pid": int(watch_pid)}
        st = _proc_start_time(int(watch_pid))
        if st > 0:
            payload["start_time"] = round(st, 3)
        return _post(base_url(cfg) + "/watch", payload, timeout=2.0, token=_token_for(cfg))
    except Exception:
        return None


def _service_watch_pid(cfg):
    """服务当前绑着的宿主 pid；服务没响应返回 -1。"""
    h = health(cfg)
    if not h:
        return -1
    return int(h.get("watch_pid") or 0)


def stop_service(cfg, if_watch_pid=None):
    """关掉本地服务；给了 if_watch_pid 就先验所有权，不是「自己那个实例」就跳过。

    返回 {"shutdown": 服务返回} 或 {"skipped": True, "watch_pid": X, "want": Y}。
    语义约定：**跳过不算失败**（退出码仍是 0）——避免别的宿主进程退出时误杀本服务。
    """
    if if_watch_pid is not None:
        want = int(if_watch_pid)
        h = health(cfg)
        if not h:
            print("跳过：服务未响应 /health（没在跑或正在启动），无需关闭")
            return {"skipped": True, "reason": "health-unreachable", "want": want}
        got = int(h.get("watch_pid") or 0)
        if got != want:
            print("跳过：服务的 watch_pid=%s，不是 %s" % (got, want))
            return {"skipped": True, "watch_pid": got, "want": want}
    return {"shutdown": _post(base_url(cfg) + "/shutdown", {}, timeout=5.0, token=_token_for(cfg))}


# M1-watchpid：环境变量里的宿主 pid 只信一次「此刻确实活着」。
# 索引进程/测试进程经常从上一个宿主继承这个变量，照单全收会把服务绑到不存在的 pid 上，
# 宿主一退服务立刻被判死（hu 事故就是这么来的）。死的直接丢弃并警告一次。
_HOST_PID_WARNED = set()


def _verified_host_pid():
    pid = int(os.environ.get("VECTOR_MEMORY_WATCH_PID") or 0)
    if pid <= 0:
        return 0
    if _pid_alive(pid):
        return pid
    if pid not in _HOST_PID_WARNED:
        _HOST_PID_WARNED.add(pid)
        try:
            print("忽略 VECTOR_MEMORY_WATCH_PID=%d：该进程已不存在（继承来的旧 pid）" % pid, flush=True)
        except Exception:
            pass
    return 0


def ensure_service(cfg, verbose=False, watch_pid=None):
    """返回 /health 结果（embed 已就绪）；未运行则拉起守护进程。

    watch_pid = 宿主（DSH）进程 PID；服务会盯着它，宿主退出后自动关闭，
    避免关掉 DSH 后 Python 进程还驻留占内存。也可用环境变量
    VECTOR_MEMORY_WATCH_PID 传入。启动失败（例如端口被上一代实例占用）会
    自动重试，最多 3 次；每次失败都记下退出码与日志末尾，方便排查。

    SVC-②：索引模式（build_index 里置位 _INDEX_MODE）下**不认领任何宿主 pid**，
    拉起的服务带 --no-watch ——「某个宿主退出」不再等于「索引请求全部断连」。
    """
    if _INDEX_MODE.get("on"):
        watch_pid = None
    else:
        env_pid = _verified_host_pid()
        if not watch_pid and env_pid:
            # 只有「此刻确实活着」的宿主 pid 才拿来绑定（见 _verified_host_pid）。
            watch_pid = env_pid
    h = health(cfg)
    if h and h.get("embed"):
        if watch_pid:
            _watch_service(cfg, watch_pid)
        return h
    if h and not h.get("embed") and verbose:
        print("[vec] 服务在启动中，等待模型加载…")

    proc = None
    spawned_at = 0.0
    attempts = 0
    port_busy = False
    deadline = time.time() + float(cfg["service"].get("start_timeout_sec", 90))
    while time.time() < deadline:
        # 注意：uv venv 的 python.exe 是转发壳，spawn 后它会立刻 exit 0，
        # 真正的解释器是它的子进程。所以只有「退出 + 健康检查也连不上」才算失败，
        # 否则会把一次正常启动误判成失败，重复拉起造成端口竞争。
        if (proc is not None and proc.poll() is not None
                and time.time() - spawned_at > 2.0 and health(cfg) is None):
            code = proc.returncode
            proc = None
            attempts += 1
            if attempts >= 3:
                raise RuntimeError(
                    "向量服务连续 %d 次启动失败（最后一次 exit %s）。日志末尾：\n%s"
                    % (attempts, code, _log_tail(cfg))
                )
            if verbose:
                print("[vec] 服务启动失败（exit %s），重试第 %d 次…" % (code, attempts))
        if proc is None:
            h = health(cfg)
            if h and h.get("embed"):
                if watch_pid:
                    _watch_service(cfg, watch_pid)
                return h
            if not h:  # 当前确实没有服务在跑，才拉起
                # 端口已被占用（TCP 可连但 /health 不通，多半是上一代/别的宿主的实例在
                # 加载模型，或端口被别的程序占了）：宁可等/报错，也不起第二个实例。
                if _port_in_use(cfg):
                    if not port_busy:
                        port_busy = True
                        _service_warn(cfg, "端口 %s 已被占用但 /health 未响应，"
                                           "不再启动第二个实例（等待它就绪，最多 %ss）"
                                      % (int(cfg["service"].get("port", 8479)),
                                         cfg["service"].get("start_timeout_sec", 90)))
                else:
                    if verbose:
                        print("[vec] 启动本地向量服务…")
                    proc = _spawn_service(cfg, watch_pid=watch_pid, no_watch=(watch_pid is None))
                    spawned_at = time.time()
        time.sleep(0.4)
        h = health(cfg)
        if h and h.get("embed"):
            if watch_pid:
                _watch_service(cfg, watch_pid)
            return h
    if port_busy:
        raise RuntimeError(
            "服务端口 %d 已被占用但 /health 一直不通（不是本服务，或卡死）：为避免起第二个实例"
            "已放弃启动。请确认端口占用进程，或改 config.json 的 service.port。日志末尾：\n%s"
            % (int(cfg["service"].get("port", 8479)), _log_tail(cfg))
        )
    raise RuntimeError(
        "向量服务启动超时（%ss），最后日志末尾：\n%s"
        % (cfg["service"].get("start_timeout_sec", 90), _log_tail(cfg))
    )


# SVC-③：可重试的传输层异常。URLError 本身是 OSError 的子类，但 ConnectionResetError
# （WinError 10054）、TimeoutError、http.client.RemoteDisconnected 各自有路径，统一收口。
_RETRYABLE = (urllib.error.URLError, ConnectionError, TimeoutError, OSError)


def _token_invalidate(cfg=None):
    """丢弃缓存的 service token（401 时调用：服务可能重启并换了 token 文件）。"""
    try:
        d = str((cfg or {}).get("data_dir") or "").strip()
        if d:
            _TOKEN_CACHE.pop(d, None)
        else:
            _TOKEN_CACHE.clear()
    except Exception:
        pass


def _post_retry(cfg, url, payload, timeout=300, attempts=4, verbose=False, what="embed", on_fail=None):
    """带「确保服务 + 指数退避」重试的 POST（SVC-③）。

    老实现只 catch urllib.error.URLError 且只重试一次：服务被宿主退出杀掉、连接被
    重置（200s ConnectionResetError 10054）、单批算太久超时（301s）都会直接把异常抛给
    上层 → 整轮索引报废。现在这四类都进同一套重试：ensure_service 拉起/等待服务 →
    退避 1/2/4/8s → 重发；每次失败都留一行日志（stderr + serve.log）。
    """
    attempts = max(1, int(attempts or 1))
    delay = 1.0
    last = None
    for n in range(1, attempts + 1):
        try:
            return _post(url, payload, timeout=timeout, token=_token_for(cfg))
        except _RETRYABLE as e:
            last = e
            # 401 = token 失效/尚未写出：丢掉缓存，下一轮重试重新读文件（服务重启换 token 也覆盖）。
            try:
                if isinstance(e, urllib.error.HTTPError) and int(getattr(e, "code", 0) or 0) == 401:
                    _token_invalidate(cfg)
            except Exception:
                pass
            msg = ("%s 请求失败（第 %d/%d 次）：%s: %s"
                   % (what, n, attempts, type(e).__name__, e))
            print("[vec] " + msg, flush=True) if verbose else None
            try:
                _service_warn(cfg, msg)
            except Exception:
                pass
            if on_fail is not None:
                try:
                    on_fail(n, e)
                except Exception:
                    pass
            if n >= attempts:
                break
            try:
                ensure_service(cfg, verbose=verbose)
            except Exception as e2:
                try:
                    _service_warn(cfg, "重试前拉起服务失败：%s: %s" % (type(e2).__name__, e2))
                except Exception:
                    pass
            time.sleep(delay)
            delay = min(delay * 2.0, 8.0)
    raise last


def _lease_service(cfg, sec=300.0):
    """向常驻服务申请「索引租约」（SVC-②）：租约有效期内即使宿主退出，服务也不自杀。"""
    try:
        r = _post(base_url(cfg) + "/lease", {"sec": float(sec)}, timeout=5.0, token=_token_for(cfg))
        tok = str(r.get("token") or "")
        return tok or None
    except Exception:
        return None


def _lease_release(cfg, token):
    if not token:
        return False
    try:
        r = _post(base_url(cfg) + "/lease/release", {"token": str(token)}, timeout=5.0, token=_token_for(cfg))
        return bool(r.get("ok"))
    except Exception:
        return False


def _restore_watch_after_index(cfg):
    """索引收尾：退出索引模式，并把「跟随宿主」的关系还给服务（有宿主 env 时）。

    索引期间服务带 --no-watch（不被任何宿主退出影响）；索引跑完后如果本进程
    本来就继承着宿主 pid（插件拉起索引的情况），就重新绑定，避免服务白白驻留。

    M1-watchpid：**只在服务当前没绑任何宿主（watch_pid=0）时才还**。
    服务已经被别的实例绑着（上一个索引进程让渡时宿主还活着、或者宿主重启后又认领了）
    就原样保留 —— 否则一次索引收尾会把别的宿主的绑定覆盖成自己的，那个宿主一退
    服务照样被带走。当前绑定信息取不到（服务没响应）时退回旧行为（直接绑）。
    """
    _INDEX_MODE["on"] = False
    host = _verified_host_pid()
    if not host:
        return
    try:
        current = _service_watch_pid(cfg)
        if current < 0 or current == 0 or current == host:
            _watch_service(cfg, host)
    except Exception:
        pass


_LEASE_SEC = 300.0
_LEASE_RENEW = 120.0


def _proc_start_time(pid):
    """进程启动时间（Unix 秒）；拿不到返回 0.0。与 vecserve._proc_start_time 同一算法。"""
    pid = int(pid or 0)
    if pid <= 0:
        return 0.0
    try:
        if os.name == "nt":
            import ctypes

            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.OpenProcess.restype = ctypes.c_void_p
            k32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
            k32.GetProcessTimes.argtypes = [ctypes.c_void_p] + [ctypes.POINTER(ctypes.c_ulonglong)] * 4
            k32.CloseHandle.argtypes = [ctypes.c_void_p]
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
                return float(c.value) / 1e7 - 11644473600.0
            finally:
                k32.CloseHandle(h)
        with open("/proc/%d/stat" % pid, "rb") as f:
            raw = f.read().decode("utf-8", "replace")
        fields = raw[raw.rindex(")") + 2:].split()
        ticks = float(fields[19])
        btime = 0
        with open("/proc/stat", "rb") as f:
            for line in f.read().decode("utf-8", "replace").splitlines():
                if line.startswith("btime "):
                    btime = int(line.split()[1])
                    break
        return btime + ticks / float(os.sysconf("SC_CLK_TCK"))
    except Exception:
        return 0.0


class _ServiceLease(object):
    """索引期间的租约心跳：启动时申请，每 120s 续一次，结束后释放。

    服务侧租约默认 300s：即使索引进程被 taskkill，服务最多再跟宿主走 5 分钟，
    既不会永远赖着不退，也不会在索引跑到一半时因为宿主退出而断开。

    M1-watchpid：申请租约**成功的同时就把服务切到索引模式**（本进程失效/被杀时
    由续租线程的 finally 切回去）。原因是 SVC-② 只让「索引进程自己拉起的服务」
    不跟随宿主，而服务往往早就由别的宿主或本进程的 serve 拉起、绑着某个宿主 pid；
    不切模式的话，索引跑到一半那个宿主一退，租约还没到期服务就已经被判死。
    """

    def __init__(self, cfg, sec=_LEASE_SEC, renew=_LEASE_RENEW):
        self.cfg = cfg
        self.sec = float(sec)
        self.renew = max(10.0, float(renew))
        self.token = None
        self._stop = threading.Event()
        self._th = None
        self.started_at = 0.0

    def start(self):
        self.token = _lease_service(self.cfg, self.sec)
        if self.token:
            _INDEX_MODE["on"] = True
            self.started_at = time.time()
            self._th = threading.Thread(target=self._run, name="vec-lease", daemon=True)
            self._th.start()
        return self

    def _renew_until(self, deadline):
        """续租到 deadline 为止（lease 有效期为 duration）；服务暂时不可达就等下一轮再试。"""
        while not self._stop.wait(self.renew):
            if time.time() >= deadline:
                return
            try:
                _lease_service(self.cfg, self.sec)
            except Exception:
                pass

    def _run(self):
        try:
            self._renew_until(float("inf"))
        finally:
            # 心跳线程无论怎么结束（abort/取消/索引异常）都把服务切回跟随模式，
            # 否则服务会一直停在「不跟随任何宿主」的状态（虽然还有空闲退出兜底）。
            _restore_watch_after_index(self.cfg)

    def release(self):
        self._stop.set()
        if self.token:
            _lease_release(self.cfg, self.token)
        self.token = None
        _INDEX_MODE["on"] = False
        return True

    def extend(self, duration=90.0):
        """索引「收尾慢」时把租约延长到 duration 秒（默认 90s）。

        标志位：写索引文件（十秒级）、跑长索引后的收尾，都可能比 leases 剩下的时间还长；
        只靠一次性的 300s 租约，慢跑到 5 分钟之后服务就又变成「随时可被宿主带走」。
        这里先停掉 120s 的心跳线程，改在调用线程里按 renew 节奏续到 duration 为止
        （返回后心跳线程已结束，调用方收尾完照常 release()）。
        """
        if not self.token:
            return self
        self._stop.set()
        try:
            _lease_service(self.cfg, max(self.sec, float(duration)))
        except Exception:
            return self
        deadline = time.time() + float(duration)
        self._renew_until(deadline)
        return self


def embed_texts(cfg, texts, kind="document", verbose=False, sink=None, reused=0, t_start=None, detail=None, bulk=False):
    """kind: query | document。返回 float32 [n, dim]（已 L2 归一化）。

    sink: 可选回调 sink(part_texts, part_vecs)，每批算完立刻回调一次。
    断点续算（S1-1）用它把「已算好的一批向量」写进 append-only journal ——
    进程下一秒被杀，这批也不会白算。回调异常不会影响 embedding 本身。
    reused/t_start: 只影响 verbose 进度行（复用块数、速率与剩余时间估计），不改变结果。
    bulk: 仅批量建索引时由 build_index 传 True，HTTP body 带 "bulk": true，服务端据此跳过
    按条协作切片、整批 encode；普通交互文档嵌入与查询嵌入保持默认 False（不带该字段）。
    """
    out = []
    embed_q_ms = 0
    embed_i_ms = 0
    embed_had_timing = False
    t0 = float(t_start) if t_start else time.time()
    total = len(texts)
    batch = int(cfg["embed"].get("batch", 8))
    attempts = int((cfg.get("embed") or {}).get("retry_attempts") or 4)
    url = base_url(cfg) + "/embed"
    for i in range(0, len(texts), batch):
        part = texts[i:i + batch]
        # SVC-③：断连/超时/URLError 走统一重试（服务被宿主退出杀掉也能自愈继续）
        payload = {"texts": part, "kind": kind}
        if bulk:
            # 3.3.0（同步 3.2.1 生产热修）：批量建索引告知服务端按完整批 encode；逐 4 条切片
            # 会让 32 条请求变成 8 次编码，本机实测索引吞吐大幅下降。交互文档嵌入仍走默认切片。
            payload["bulk"] = True
        r = _post_retry(cfg, url, payload, attempts=attempts,
                        verbose=verbose, what="embed")
        vecs = r.get("vectors")
        if not isinstance(vecs, list) or len(vecs) != len(part):
            raise RuntimeError("embed 返回向量条数不符（期望 %d，实际 %s）"
                               % (len(part), len(vecs) if isinstance(vecs, list) else type(vecs).__name__))
        out.extend(vecs)
        if detail is not None:
            qv, iv = r.get("queue_ms"), r.get("infer_ms")
            if isinstance(qv, (int, float)) and isinstance(iv, (int, float)):
                embed_q_ms += int(qv)
                embed_i_ms += int(iv)
                embed_had_timing = True
        if sink is not None:
            try:
                # 与函数末尾同一口径（按行 L2 归一化）：逐批做和整批做结果逐位相同，
                # 所以 journal 回灌的向量与「现算」的向量在最终矩阵里没有差别。
                part_a = np.asarray(r["vectors"], dtype=np.float32)
                pn = np.linalg.norm(part_a, axis=1, keepdims=True)
                sink(part, part_a / np.maximum(pn, 1e-9))
            except Exception:
                pass
        if verbose:
            # 前缀格式固定：插件 supervisor.js 按 ^\[vec\] embed (\d+)\/(\d+) 解析，
            # 速率/剩余时间只能加在括号里，不能改前缀。
            done = min(i + batch, total)
            el = max(1e-6, time.time() - t0)
            rate = done / el
            extra = ""
            if reused:
                extra += "，复用 %d" % int(reused)
            if rate > 0 and done < total:
                extra += "，约 %.2f 块/s，剩余 ≈ %.0f 分钟" % (rate, (total - done) / rate / 60.0)
            print("[vec] embed %d/%d%s" % (done, total, extra))
    a = np.asarray(out, dtype=np.float32)
    if a.size:
        n = np.linalg.norm(a, axis=1, keepdims=True)
        a = a / np.maximum(n, 1e-9)
    if detail is not None:
        detail["queue_infer"] = ({"queue_ms": embed_q_ms, "infer_ms": embed_i_ms}
                                  if embed_had_timing else None)
    return a


def rerank(cfg, query, docs, top_n=None, verbose=False):
    """返回与 docs 等长的分数列表（越高越相关）。"""
    url = base_url(cfg) + "/rerank"
    body = {"query": query, "docs": docs, "top_n": top_n or len(docs)}
    attempts = int((cfg.get("rerank") or {}).get("retry_attempts") or 3)
    r = _post_retry(cfg, url, body, timeout=600, attempts=attempts, verbose=verbose, what="rerank")
    return r["scores"], r.get("ms", 0)


# ---------------------------------------------------------------- chunking
def _title(text):
    m = re.match(r"^-\s*[\d\-年月日\s:（补记）]*(?:\d{4}-\d{2}-\d{2})?\s*(.*?)(?:。|：|$)", text)
    t = (m.group(1) if m else text).strip(" *#`")
    t = re.sub(r"\s+", " ", t)
    return t[:60]


# ---------------------------------------------------------------- code symbols
# 代码文件不做语义切块，只做「符号定位」：把每个顶层符号（函数/类/类型）连同上方的
# 注释和签名后几行正文拼成一块。这样「XX 在哪定义」这类问题靠 BM25 直接命中路径+符号名，
# 不依赖 embedding 的语义理解。实测：只收顶层能把符号量砍掉约 70%。
_CODE_LANG = {
    ".py": "python", ".pyw": "python",
    ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
    ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript",
    ".cs": "csharp", ".gd": "gdscript", ".lua": "lua",
}

_RE_PY_DEF = re.compile(r"^([ \t]*)(?:async[ \t]+)?def[ \t]+([A-Za-z_]\w*)[ \t]*\(", re.M)
_RE_PY_CLASS = re.compile(r"^([ \t]*)class[ \t]+([A-Za-z_]\w*)[ \t]*(?:\(|:)", re.M)
_RE_JS_FUNC = re.compile(r"^([ \t]*)(?:export[ \t]+)?(?:default[ \t]+)?(?:async[ \t]+)?function[ \t]*\*?[ \t]*([A-Za-z_$][\w$]*)[ \t]*[<(]", re.M)
_RE_JS_CLASS = re.compile(r"^([ \t]*)(?:export[ \t]+)?(?:default[ \t]+)?(?:abstract[ \t]+)?class[ \t]+([A-Za-z_$][\w$]*)", re.M)
_RE_JS_ARROW = re.compile(r"^([ \t]*)(?:export[ \t]+)?(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)[ \t]*(?::[^=\n]{0,80})?=[ \t]*(?:async[ \t]*)?(?:\([^)\n]{0,200}\)|[A-Za-z_$][\w$]*)[ \t]*=>", re.M)
_RE_JS_ASSIGN = re.compile(r"^([ \t]*)(?:export[ \t]+)?(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)[ \t]*(?::[^=\n]{0,80})?=[ \t]*(?:async[ \t]+)?function\b", re.M)
_RE_TS_TYPE = re.compile(r"^([ \t]*)(?:export[ \t]+)?(?:declare[ \t]+)?(?:interface|type|enum)[ \t]+([A-Za-z_$][\w$]*)", re.M)
# C#：只收顶层类型（方法有缩进，天然被排除）；Unity 工程大量 .cs，类名定位够用
_RE_CS_TYPE = re.compile(r"^([ \t]*)(?:(?:public|internal|private|protected|static|sealed|abstract|partial|readonly)[ \t]+)*(?:class|struct|interface|enum|record)[ \t]+([A-Za-z_]\w*)", re.M)
# GDScript：Godot 工程，顶层 func / class_name
_RE_GD_FUNC = re.compile(r"^([ \t]*)func[ \t]+([A-Za-z_]\w*)[ \t]*\(", re.M)
_RE_GD_CLASS = re.compile(r"^([ \t]*)class_name[ \t]+([A-Za-z_]\w*)", re.M)
# Lua：顶层 function / local function
_RE_LUA_FUNC = re.compile(r"^([ \t]*)(?:local[ \t]+)?function[ \t]+([A-Za-z_][\w.:]*)", re.M)

_CODE_SPECS = {
    "python": [("def", _RE_PY_DEF), ("class", _RE_PY_CLASS)],
    "javascript": [("function", _RE_JS_FUNC), ("class", _RE_JS_CLASS),
                   ("const", _RE_JS_ARROW), ("const", _RE_JS_ASSIGN)],
    "typescript": [("function", _RE_JS_FUNC), ("class", _RE_JS_CLASS),
                   ("const", _RE_JS_ARROW), ("const", _RE_JS_ASSIGN),
                   ("type", _RE_TS_TYPE)],
    "csharp": [("type", _RE_CS_TYPE)],
    "gdscript": [("func", _RE_GD_FUNC), ("class_name", _RE_GD_CLASS)],
    "lua": [("function", _RE_LUA_FUNC)],
}


def _comment_lines(lines, lang):
    """逐行标记「处于注释中」，用于过滤注释里的假符号（如 `# def old_impl(x):`）。"""
    flags = [False] * len(lines)
    if lang == "python":
        in_doc = False
        for i, line in enumerate(lines):
            st = line.strip()
            if in_doc:
                flags[i] = True
                if st.count('"""') % 2 == 1 or st.count("'''") % 2 == 1:
                    in_doc = False
                continue
            if st.startswith("#"):
                flags[i] = True
                continue
            for q in ('"""', "'''"):
                if st.startswith(q) and st.count(q) % 2 == 1:
                    in_doc = True
                    flags[i] = True
                    break
        return flags
    if lang == "lua":
        for i, line in enumerate(lines):
            if line.strip().startswith("--"):
                flags[i] = True
        return flags
    in_block = False
    for i, line in enumerate(lines):
        st = line.strip()
        if in_block:
            flags[i] = True
            if "*/" in st:
                in_block = False
            continue
        if st.startswith("//") or st.startswith("*") or st.startswith("/**") or st.startswith("/*"):
            flags[i] = True
            if st.startswith("/*") and "*/" not in st:
                in_block = True
            continue
    return flags


def chunk_code(path, cfg, rel=""):
    """把代码文件切成「符号块」：[{text, line, heading}]，只收顶层符号。"""
    suffix = os.path.splitext(path)[1].lower()
    lang = _CODE_LANG.get(suffix)
    if not lang:
        return []
    opts = cfg.get("code") or {}
    cap = opts.get("max_symbols_per_file")
    if cap is None:
        cap = (cfg.get("project_index") or {}).get("max_symbols_per_file", 20)
    max_syms = int(cap or 20)
    with open(path, encoding="utf-8", errors="replace") as f:
        raw = f.read()
    lines = raw.splitlines()
    if not lines:
        return []
    flags = _comment_lines(lines, lang)

    # 收集顶层符号（缩进 0 才算；C# 放宽到 4 空格，因为大量工程把类包在 namespace 里）
    indent_limit = 4 if lang == "csharp" else 0
    found = []
    for kind, rx in _CODE_SPECS.get(lang, []):
        for m in rx.finditer(raw):
            if len(m.group(1).expandtabs(4)) > indent_limit:
                continue
            ln = raw.count("\n", 0, m.start()) + 1
            if ln - 1 < len(flags) and flags[ln - 1]:
                continue
            found.append((ln, kind, m.group(2)))
    found.sort(key=lambda x: x[0])
    picked, seen = [], set()
    for ln, kind, name in found:
        if ln in seen:
            continue
        seen.add(ln)
        picked.append((ln, kind, name))
        if len(picked) >= max_syms:
            break
    if not picked:
        return []

    head_mark = ("#",) if lang == "python" else ("//", "*", "/*", "/**")
    out = []
    for ln, kind, name in picked:
        head = []
        j = ln - 2
        while j >= 0 and len(head) < 6:
            t = lines[j].strip()
            if not t:
                if head:
                    break
                j -= 1
                continue
            if t.startswith(head_mark) or t.startswith("@"):
                # 注释里顺手写的代码示例（如 `# def old_impl(x):`）不是文档，跳过
                if re.search(r"\b(?:def|class|function|func)\b", t):
                    j -= 1
                    continue
                head.insert(0, re.sub(r"^(?://+|#+|\*+|/\*+|\*/)\s?", "", t))
                j -= 1
                continue
            break
        body = [x.rstrip() for x in lines[ln - 1: ln + 4] if x.strip()]
        head_txt = " ".join(head).strip()
        text = " | ".join(x for x in [
            "%s · %s · %s %s" % (rel or os.path.basename(path), lang, kind, name),
            head_txt,
            " / ".join(body),
        ] if x)
        out.append({"text": text[:int(cfg["chunk"].get("max_chars", 1200))],
                    "line": ln, "heading": "%s %s" % (kind, name)})
    return out


_DATE_RE = re.compile(r"(20\d{2})-(\d{2})-(\d{2})")


def _split_long(blocks, cfg):
    """把超长块按句子边界细切（默认关闭）。

    动机：一条上千字的决策整块拿去算 cosine，跟一句短问句的相似度会被稀释；
    切成 ~split_chars 的子块分别算，命中率更高。子块共用原 line，所以引用仍指回整条；
    search() 里再按 (rel, line) 去重，避免 k 条结果全是同一条的碎片。
    """
    c = cfg.get("chunk") or {}
    if not c.get("split_long"):
        return blocks
    limit = int(c.get("split_chars", 700) or 700)
    if limit < 200:
        limit = 200
    out = []
    for b in blocks:
        text = b.get("text") or ""
        if len(text) <= int(limit * 1.5):
            out.append(b)
            continue
        parts = []
        buf = ""
        for piece in re.split(r"(?<=[。！？；!?;])", text):
            if not piece:
                continue
            if buf and len(buf) + len(piece) > limit:
                parts.append(buf)
                buf = piece
            else:
                buf += piece
        if buf:
            parts.append(buf)
        if len(parts) <= 1:
            out.append(b)
            continue
        for n, part in enumerate(parts):
            part = part.strip()
            if len(part) < 20:
                continue
            nb = dict(b)
            nb["text"] = part
            nb["ptext"] = text          # 父块全文：检索用子块、展示用父块
            nb["part"] = n + 1
            nb["of"] = len(parts)
            out.append(nb)
    return out


def _clamp_hard(text, cfg):
    """单块硬上限兜底（审计 PY-05）。

    切分（split_long）默认关着，因为实测切了反而掉点；但「一整条几千字都在一个块里」
    的极端输入仍要防：超硬上限就截断并标注，避免一次 embed 一个几 MB 的块把内存打爆。
    """
    limit = int((cfg.get("chunk") or {}).get("hard_max_chars", 8000) or 0)
    if limit <= 0 or len(text) <= limit:
        return text
    return text[:limit] + "…（原文过长，已截断 %d 字）" % (len(text) - limit)


def chunk_file(path, cfg, rel):
    """把一个文件切成 chunk 列表：[{text, line, heading}]

    按扩展名分派：.docx / .pdf / 代码文件走各自的解析器，其余（.md/.mdx/.txt/.rst）走原来的按行切块。
    **必须在 open() 之前分派**：docx/pdf 是二进制，用 errors="replace" 打开不会报错，只会静静产出乱码块。
    """
    suffix = os.path.splitext(path)[1].lower()
    if suffix == ".docx":
        return chunk_docx(path, cfg)
    if suffix == ".pdf":
        return chunk_pdf(path, cfg)
    if suffix in _CODE_LANG:
        return chunk_code(path, cfg, rel)
    min_chars = int(cfg["chunk"].get("min_chars", 40))
    max_chars = int(cfg["chunk"].get("max_chars", 1200))
    with open(path, encoding="utf-8", errors="replace") as f:
        raw = f.read()

    # decisions.md：一条决策（以 "- " 开头的整行）就是一个 chunk，天然语义完整
    if os.path.basename(path) == "decisions.md":
        out = []
        for i, line in enumerate(raw.splitlines()):
            if line.startswith("- ") and len(line.strip()) >= min_chars:
                out.append({"text": line.strip(), "line": i + 1, "heading": _title(line)})
        return _split_long(out, cfg)

    out = []
    buf = []
    heading = ""
    start = 1

    def flush():
        if not buf:
            return
        text = " ".join(x.strip() for x in buf if x.strip()).strip()
        if len(text) >= min_chars:
            out.append({"text": text, "line": start, "heading": heading})

    for i, line in enumerate(raw.splitlines()):
        s = line.strip()
        if line.startswith("#"):
            flush()
            buf = [s]
            heading = s.strip("# ").strip()
            start = i + 1
            continue
        if s.startswith("- ") or s.startswith("* "):
            # 每条要点单独成块：语义更纯，检索更准（与 decisions.md 同理）
            flush()
            buf = [s]
            start = i + 1
            continue
        if not s:
            flush()
            buf = []
            continue
        if not buf:
            buf = []
            start = i + 1
        buf.append(s)
        if len(" ".join(buf)) > max_chars:
            flush()
            buf = []
    flush()
    return _split_long(out, cfg)


# ---------------------------------------------------------------- docx
def _docx_paragraphs(path):
    """从 .docx 里按文档顺序抽段落文本。零依赖：docx 就是个 zip + XML。

    返回 [(段落文本, 段落序号)]。表格单元格里的文字也在 document.xml 里，按顺序收进来。
    """
    import zipfile
    import xml.etree.ElementTree as ET

    with zipfile.ZipFile(path) as z:
        try:
            data = z.read("word/document.xml")
        except KeyError:
            return []
    ns = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
    root = ET.fromstring(data)
    out = []
    for idx, para in enumerate(root.iter(ns + "p")):
        parts = [node.text or "" for node in para.iter(ns + "t")]
        text = "".join(parts).strip()
        if text:
            out.append((text, idx + 1))
    return out


def chunk_docx(path, cfg):
    """把 .docx 切成 chunk：多个短段落合并成一块，长段落按 max_chars 硬切。"""
    min_chars = int(cfg["chunk"].get("min_chars", 40))
    max_chars = int(cfg["chunk"].get("max_chars", 1200))
    target = max(min_chars * 4, min(max_chars, 900))
    paras = _docx_paragraphs(path)
    if not paras:
        return []

    # 标题推断：短、无句号、不是以标点结尾的段落当标题（最多 60 字）
    heading = ""
    out = []
    buf = []
    start = 1
    first = paras[0][0]

    def flush():
        if not buf:
            return
        text = " ".join(buf).strip()
        if len(text) >= min_chars:
            out.append({"text": text, "line": start, "heading": heading})

    for pos, (text, line_no) in enumerate(paras):
        # 第一段短、不以句读结尾 → 当作整篇的标题（docx 里没有样式的可靠标题信息）
        if pos == 0 and len(text) <= 40 and not re.search(r"[。；;，,]$", text):
            heading = text[:60]
        if not buf:
            start = line_no
        buf.append(text)
        if len(" ".join(buf)) >= target:
            flush()
            buf = []
    flush()

    # 兜底：整篇只有一段超长文本时按 max_chars 硬切
    if not out:
        joined = " ".join(t for t, _ in paras)
        for i in range(0, len(joined), max_chars):
            piece = joined[i:i + max_chars].strip()
            if len(piece) >= min_chars:
                out.append({"text": piece, "line": 1, "heading": ""})
    return out


def _pdf_available():
    try:
        import pypdf  # noqa: F401
        return True
    except Exception:
        return False


def chunk_pdf(path, cfg):
    """把 .pdf 切成 chunk。需要 pypdf；没装就返回空（调用方会跳过并计数）。

    两个实测要点：
    - 中文论文/电子书常带「空密码加密」（只限制编辑不限制阅读），不解密 pypdf 会抛
      DependencyError: cryptography>=3.1 is required for AES algorithm；空密码 decrypt 即可。
    - 扫描件没有文本层，extract_text 返回空白，这类文件会产出 0 块 —— 属预期，不报错。
    """
    try:
        from pypdf import PdfReader
    except Exception:
        return []
    min_chars = int(cfg["chunk"].get("min_chars", 40))
    max_chars = int(cfg["chunk"].get("max_chars", 1200))
    try:
        max_pages = int(cfg["chunk"].get("max_pdf_pages", 400))
    except Exception:
        max_pages = 400
    try:
        reader = PdfReader(path)
    except Exception:
        return []
    try:
        if getattr(reader, "is_encrypted", False):
            try:
                reader.decrypt("")
            except Exception:
                return []
    except Exception:
        pass
    out = []
    for page_no, page in enumerate(reader.pages[:max_pages], start=1):
        try:
            text = (page.extract_text() or "").strip()
        except Exception:
            continue
        if not text:
            continue
        # 每页再按 max_chars 切，避免长页变成一个巨块
        for i in range(0, len(text), max_chars):
            piece = re.sub(r"\s+", " ", text[i:i + max_chars]).strip()
            if len(piece) >= min_chars:
                out.append({"text": piece, "line": page_no, "heading": f"第 {page_no} 页"})
    return out


# 索引时永远跳过的噪音目录（项目可能在任意盘符，仓库里这类目录最容易把索引撑爆）
_DEFAULT_EXCLUDE_DIRS = [
    "node_modules", ".git", ".svn", ".hg", "dist", "build", "out", "target",
    "venv", ".venv", "env", "__pycache__", ".idea", ".vscode", ".next", ".nuxt",
    "vendor", "coverage", ".pytest_cache", ".mypy_cache", "site-packages",
    ".cache", "bin", "obj", "deps",
    "addons", "3rd_party", "third_party", "external",
]

_FILE_ATTRIBUTE_REPARSE_POINT = 0x400


def _is_reparse_dir(p):
    """p 是不是 junction / 符号链接这类重解析点（枚举时一律不进去）。

    Windows 的 junction 看起来就是普通目录，glob(recursive=True) 会一路走进去：曾经有个
    symroot 指向 C:\\Windows（35 万条目、一次枚举几十秒），既慢，又会把源外的文件当成源内
    的。所以遍历到这类目录就整棵剪掉，只认配置里真正属于本源的树。
    """
    try:
        st = os.lstat(p)
    except OSError:
        return True                    # 属性都拿不到，按不可进入处理
    if getattr(st, "st_file_attributes", 0) & _FILE_ATTRIBUTE_REPARSE_POINT:
        return True
    try:
        return os.path.islink(p)
    except OSError:
        return True


def _real_norm_path(p):
    """realpath + normcase 的可比较路径；解析失败返回 None（按不可用处理）。"""
    try:
        return os.path.normcase(os.path.realpath(os.path.abspath(p)))
    except (OSError, ValueError):
        return None


def _path_within_source_root(path, src):
    """文件型链接/重解析点的收录边界：realpath 之后必须落在所属源 root 内。

    与 read_source_file/_configured_roots 的 realpath+normcase 前缀比较同口径，
    只是限定为「所属源」的 root（比读取时允许任意已配置源更严），避免一个源内的
    链接把另一个源或源外的内容以本源的标签/相对路径带进索引。根内合法链接保留；
    越界/解析失败的链接直接跳过，不进入 chunks/vectors/metadata/manifest。
    """
    root = (src or {}).get("root") if isinstance(src, dict) else None
    if not root:
        return False
    real = _real_norm_path(path)
    root_real = _real_norm_path(root)
    if not real or not root_real:
        return False
    if real == root_real:
        return True
    base = root_real.rstrip("\\/")
    if not base:
        return False
    return real.startswith(base + os.sep)


def _pat_segments(pat):
    return [s for s in str(pat).replace("\\", "/").split("/") if s]


def _walk_glob(root, pat, exclude=None, exclude_globs=None):
    """glob.glob(os.path.join(root, pat), recursive=True) 的受限替代。

    匹配语义与 glob 对齐（逐 pattern 各自遍历、`**` 可匹配零级、以 . 开头的名字默认不跟、
    Windows 下大小写不敏感、命中的目录也原样返回由调用方 isfile 过滤），差别只有两点：
      1) 重解析点（junction / symlink 目录）不进去；
      2) exclude_dirs / exclude_globs 在进入目录之前剪掉，不再「先整棵遍历、之后再过滤」。
    这两处正是 harness-project 枚举从几十秒降到毫秒级的原因。
    """
    segs = _pat_segments(pat)
    if not segs:
        return []
    exclude = exclude or set()
    xg = [g.lower().replace("\\", "/") for g in (exclude_globs or [])]
    out = []

    def pruned(name, rel_parts):
        if name.lower() in exclude:
            return True
        if not xg:
            return False
        relp = "/".join(rel_parts).lower()
        for g in xg:
            if fnmatch.fnmatch(name.lower(), g) or fnmatch.fnmatch(relp, g):
                return True
        return False

    def listdir(d):
        try:
            with os.scandir(d) as it:
                return list(it)
        except OSError:
            return []

    def walk(cur, i, rel_parts):
        if i >= len(segs):
            out.append(cur)
            return
        seg = segs[i]
        if seg == "**":
            walk(cur, i + 1, rel_parts)                 # `**` 匹配零级（如 **/*.md 的根层文件）
            for e in listdir(cur):
                name = e.name
                if name.startswith("."):
                    continue                            # glob 默认不跟隐藏项
                try:
                    is_dir = e.is_dir(follow_symlinks=False)
                except OSError:
                    continue
                if is_dir:
                    child = e.path
                    if pruned(name, rel_parts + [name]) or _is_reparse_dir(child):
                        continue
                    walk(child, i, rel_parts + [name])  # 继续吃 `**`
                elif i + 1 == len(segs):
                    out.append(e.path)
            return
        for e in listdir(cur):
            name = e.name
            if name.startswith(".") and not seg.startswith("."):
                continue
            if not fnmatch.fnmatch(name, seg):
                continue
            try:
                is_dir = e.is_dir(follow_symlinks=False)
            except OSError:
                continue
            if is_dir:
                child = e.path
                if pruned(name, rel_parts + [name]) or _is_reparse_dir(child):
                    continue
                walk(child, i + 1, rel_parts + [name])
            elif i + 1 == len(segs):
                out.append(e.path)

    walk(os.path.abspath(root), 0, [])
    return out


def all_sources(cfg):
    """全局 sources（memory / harness-project）+ 动态注册的项目 sources。

    项目 source 由插件在会话里注册到 config.json 的 `projects` 数组，
    所以「跨盘项目」和内置记忆走同一条索引/检索链路，不需要第二套代码。
    """
    out = []
    for s in cfg.get("sources") or []:
        out.append(dict(s))
    for s in project_sources(cfg):
        if s.get("enabled") is False:
            continue
        out.append(dict(s))
    return [s for s in out if s.get("root") and os.path.isdir(s["root"])]


def project_sources(cfg):
    """动态注册的项目源。新键 project_sources；兼容早期的 projects 数组写法。"""
    for key in ("project_sources", "projects"):
        v = cfg.get(key)
        if isinstance(v, list):
            return v
    return []


def _src_label(src):
    root = os.path.abspath(src["root"])
    return src.get("label") or os.path.basename(root.rstrip("\\/")) or root[:2]


def _collect_src_files(cfg, src, roots, names, accept, seen):
    """单源候选文件：扩展名白名单 + 排除噪音目录 + 单文件大小上限 + 嵌套归属 + 排序 + 截 max_files。

    iter_source_files（正文切块）与 digest 文件卡共用这一份口径 —— 两种模式对「哪些文件
    算可索引」必须完全一致，否则同一份配置切出来的文件数会对不上。
    返回 [(rel, 绝对路径, 原路径)]，已按（浅目录、文档优先、路径）排序并截断；不改 seen。
    """
    root = os.path.abspath(src["root"])
    exts = accept[root]
    exclude = set(x.lower() for x in _DEFAULT_EXCLUDE_DIRS)
    exclude |= set(x.lower() for x in (src.get("exclude_dirs") or []))
    try:
        max_kb = int(src.get("max_file_kb") or (cfg.get("project_index") or {}).get("max_file_kb", 512))
    except Exception:
        max_kb = 512
    try:
        max_files = int(src.get("max_files") or (cfg.get("project_index") or {}).get("max_files", 200))
    except Exception:
        max_files = 200
    try:
        max_pdf_kb = int(src.get("max_pdf_kb") or (cfg.get("project_index") or {}).get("max_pdf_kb", 8192))
    except Exception:
        max_pdf_kb = 8192
    doc_exts = (".md", ".mdx", ".txt", ".rst", ".docx", ".pdf")
    cand = []
    for pat in src.get("globs") or ["**/*.md"]:
        for p in _walk_glob(root, pat, exclude, src.get("exclude_globs")):
            if not os.path.isfile(p):
                continue
            # 文件型 symlink / 重解析点：realpath 后必须仍在所属源 root 内（与 read 边界同口径）；
            # 越界链接直接跳过（不进 chunks/vectors/metadata/manifest），根内合法链接保留。
            if not _path_within_source_root(p, src):
                continue
            low = p.lower()
            if not low.endswith(exts):
                continue
            try:
                rel = os.path.relpath(p, root).replace("\\", "/")
            except Exception:
                continue
            if set(x.lower() for x in rel.split("/")[:-1]) & exclude:
                continue
            try:
                size = os.path.getsize(p)
            except OSError:
                continue
            if size > max_kb * 1024:
                # PDF 天然比文本大：65 页中文论文就 4~8MB，用同一 512KB 上限会把它们全部排除。
                if not (low.endswith(".pdf") and size <= max_pdf_kb * 1024):
                    continue
            ap = os.path.abspath(p)
            if ap in seen:
                continue
            # 嵌套源归属：最长前缀、且该根接受这种扩展名，才算它
            owner = None
            owner_len = -1
            alow = ap.lower()
            for other in roots:
                olow = other.lower()
                if not (alow == olow or alow.startswith(olow + os.sep)):
                    continue
                if not alow.endswith(accept.get(other, (".md",))):
                    continue
                if len(other) > owner_len:
                    owner_len = len(other)
                    owner = names[other]
            if owner is not None and owner != src["name"]:
                continue
            cand.append((rel.count("/"), 0 if low.endswith(doc_exts) else 1, rel.lower(), ap, p))
    cand.sort()
    out, n = [], 0
    for _depth, _kind, rel, ap, p in cand:
        if n >= max_files:
            break
        n += 1
        out.append((rel, ap, p))
    return out


def iter_source_files(cfg, only=None):
    """遍历所有源文件。

    支持：扩展名白名单（默认 .md）、排除噪音目录、单文件大小上限、单源文件数上限。
    截断策略：候选先排序（浅目录优先、文档优先于代码），再取前 max_files 个。
    否则大项目的 addons/ 会先把名额占满，真正的文档与业务代码反而进不来。

    源级 catalog / digest 模式跳过：这两种模式都不切正文（catalog 出目录卡、digest 出文件卡），
    文件清单由各自的构建函数用 _collect_src_files 拿。

    only: 只枚举这些源（--only 用）。以前是「先枚举全部再过滤」，单源增量光枚举就要
    80 多秒；现在枚举阶段就按源名跳过，剩下的源根本不碰磁盘。
    """
    seen = set()
    sources = all_sources(cfg)
    only_set = set(only or []) or None
    roots = [os.path.abspath(x["root"]) for x in sources]
    names = {os.path.abspath(x["root"]): x["name"] for x in sources}
    accept = dict((os.path.abspath(x["root"]),
                   tuple(e.lower() for e in (x.get("extensions") or [".md"])))
                  for x in sources)
    for src in sources:
        if only_set is not None and src["name"] not in only_set:
            continue
        if _src_mode(src) in ("catalog", "digest"):
            continue
        for _rel, ap, p in _collect_src_files(cfg, src, roots, names, accept, seen):
            seen.add(ap)
            yield src["name"], p


# ---------------------------------------------------------------- 源级模式（冷热分档，S2-5）
# 两条源级约束，只在源配置里出现对应键时生效；两个键都不写时下面所有分支都不触发，
# 行为与改前逐字节一致（旧配置零变化是硬要求）：
#   1) mode="catalog"（也兼容 tier="cold"）：该源正文一律不切块，只生成一张「源目录卡」
#      （项目名/路径/文件数/最后活动/文件清单）切成 1..5 块参与索引与检索。冷项目被检索
#      命中时，上层据 meta 里的 catalog/source_mode 提示「正文未索引，可展开现场索引」；
#   2) max_chunks=N：切正文时累计到 N 块就停，stats 里报 truncated_files/truncated_chunks，
#      防止任何单源再次出现上万块的无底洞（DSK 事故：一次切出 12,277 块）。
_CARD_MAX_FILES = 60        # 目录卡最多逐条列多少个文件
_CARD_MAX_CHUNKS = 5        # 一张目录卡最多切成几块
_CARD_HEAD_BYTES = 4096     # 取标题只读文件头：不为了一张卡把整盘文件读一遍
_CARD_REL = "（源目录卡）"   # 目录卡在源内的伪相对路径（写进 meta.rel，便于识别）


def _src_digest_marker(src):
    """源配置里是否写了 digest 模式（mode 或 tier 任一为 digest 即算）。"""
    m = str(src.get("mode") or "").strip().lower()
    t = str(src.get("tier") or "").strip().lower()
    return m in ("digest", "file_card", "card_digest") or t == "digest"


def _src_catalog_marker(src):
    """源配置里是否写了 catalog 模式（mode 或 tier 任一为冷源标记即算）。"""
    m = str(src.get("mode") or "").strip().lower()
    t = str(src.get("tier") or "").strip().lower()
    return m in ("catalog", "cold", "card", "catalog_card") or t in ("cold", "catalog")


def _src_mode(src):
    """源级索引模式："catalog"（冷源，只出目录卡）/ "digest"（热源，每文件一张文件卡）/
    "full"（默认，正文切块）。

    兼容两种写法：{"mode": "..."} 与 {"tier": "..."}；都不写 = full。
    catalog 与 digest 同时配置时 **catalog 优先**（更省），冲突由 build_index 打一行 warn。
    """
    m = str(src.get("mode") or "").strip().lower()
    if m in ("catalog", "cold", "card", "catalog_card"):
        return "catalog"
    t = str(src.get("tier") or "").strip().lower()
    if t in ("cold", "catalog"):
        return "catalog"
    if _src_digest_marker(src):
        return "digest"
    return "full"


def _src_max_chunks(src):
    """源级块数上限；0/缺省/写错 = 不限。"""
    try:
        n = int(src.get("max_chunks") or 0)
    except Exception:
        return 0
    return n if n > 0 else 0


def _card_title(path):
    """取文件标题（只读文件头）：md 取第一个 # 标题，frontmatter 取 title/name。"""
    try:
        with open(path, "rb") as f:
            head = f.read(_CARD_HEAD_BYTES)
    except OSError:
        return ""
    text = head.decode("utf-8", "replace")
    for line in text.splitlines()[:60]:
        s = line.strip().lstrip("\ufeff")
        if not s or s in ("---", "+++", "***", "- - -"):
            continue
        mt = re.match(r"^(?:title|name|标题)\s*[:：]\s*(.+)$", s, re.I)
        if mt:
            s = mt.group(1).strip().strip("\"'")
        else:
            s = re.sub(r"^#+\s*", "", s)
            s = re.sub(r"^(?:>\s*)+", "", s)      # 引用块前缀
            s = re.sub(r"^[-*+]\s+", "", s)       # 列表符号
            s = re.sub(r"^#+\s*", "", s)          # 「> ## 标题」剥完引用还剩井号
        s = re.sub(r"\s+", " ", s).strip()
        if not s:
            continue
        if s[:2] in ("//", ">>", "/*", "#!") or s[:3] in ("```", "===", "---"):
            continue                      # 注释开头/代码围栏/分隔线，不当标题
        core = s.replace(" ", "")
        info = sum(1 for ch in core if ch.isalnum())
        if len(core) >= 4 and info < len(core) * 0.45:
            continue                      # ASCII 画/纯符号行，读起来不是人话
        return s[:60]
    return ""


def _card_scan(src, cfg):
    """扫一遍源目录，为目录卡取材料（不读正文、不算向量）。

    与 iter_source_files 同口径（globs / extensions / exclude_dirs / 大小上限），
    只有两点不同：不截 max_files（卡片要说清「一共多少文件」）；超大小的文件不丢，
    而是标记「跳过」——否则卡片会谎称目录里只有几个文件。
    """
    root = os.path.abspath(src["root"])
    exts = tuple(e.lower() for e in (src.get("extensions") or [".md"]))
    exclude = set(x.lower() for x in _DEFAULT_EXCLUDE_DIRS)
    exclude |= set(x.lower() for x in (src.get("exclude_dirs") or []))
    try:
        max_kb = int(src.get("max_file_kb") or (cfg.get("project_index") or {}).get("max_file_kb", 512))
    except Exception:
        max_kb = 512
    try:
        max_pdf_kb = int(src.get("max_pdf_kb") or (cfg.get("project_index") or {}).get("max_pdf_kb", 8192))
    except Exception:
        max_pdf_kb = 8192
    try:
        max_files = int(src.get("max_files") or (cfg.get("project_index") or {}).get("max_files", 200))
    except Exception:
        max_files = 200
    doc_exts = (".md", ".mdx", ".txt", ".rst", ".docx", ".pdf")
    seen = {}
    for pat in src.get("globs") or ["**/*.md"]:
        for p_ in _walk_glob(root, pat, exclude, src.get("exclude_globs")):
            if not os.path.isfile(p_):
                continue
            # 目录卡口径与正文/文件卡一致：越界文件链接不登记、不读标题，避免把源外内容带进卡片块。
            if not _path_within_source_root(p_, src):
                continue
            low = p_.lower()
            if not low.endswith(exts):
                continue
            try:
                rel = os.path.relpath(p_, root).replace("\\", "/")
            except Exception:
                continue
            if set(x.lower() for x in rel.split("/")[:-1]) & exclude:
                continue
            ap = os.path.abspath(p_)
            if ap in seen:
                continue
            try:
                size = os.path.getsize(ap)
                mtime = os.stat(ap).st_mtime
            except OSError:
                continue
            skip = ""
            if size > max_kb * 1024 and not (low.endswith(".pdf") and size <= max_pdf_kb * 1024):
                skip = "超出大小上限，展开也不索引"
            seen[ap] = {"rel": rel, "size": size, "mtime": mtime, "depth": rel.count("/"),
                        "doc": 0 if low.endswith(doc_exts) else 1, "skip": skip, "title": ""}
    files = list(seen.values())
    indexable = sum(1 for f in files if not f["skip"])
    last = max([f["mtime"] for f in files], default=0.0)
    for f in files:
        if not f["skip"]:
            f["title"] = _card_title(os.path.join(root, f["rel"]))
    # 排序口径：根目录浅的、有标题的、体积小的优先——一张卡只列 60 行，先列信息量大的
    files.sort(key=lambda f: (f["depth"], 0 if f["title"] else 1, f["doc"], f["size"], f["rel"].lower()))
    return {"files": files, "count": len(files), "indexable": indexable,
            "max_files": max_files, "bytes": sum(f["size"] for f in files),
            "last_mtime": last}


def _card_pack(lines, budget):
    """把卡片行按 budget 字符装块（与 chunk_file 的按行装块同口径）。"""
    out, buf, used = [], [], 0
    for line in lines:
        ln = len(line) + 1
        if buf and used + ln > budget:
            out.append("\n".join(buf))
            buf, used = [], 0
        buf.append(line)
        used += ln
    if buf:
        out.append("\n".join(buf))
    return out


def build_catalog_chunks(cfg, src, verbose=False):
    """冷源目录卡：扫目录 + 每文件一行标题，返回 1.._CARD_MAX_CHUNKS 个块。

    返回 [{text, line, heading, card_files, card_indexable, card_last_activity}]。
    每块 text 都要整块送去算向量（否则冷源检索不到）；开头带 [源目录卡] 标签，
    多条命中时人也能一眼看出这是目录卡而不是正文。
    """
    info = _card_scan(src, cfg)
    label = _src_label(src)
    root = os.path.abspath(src["root"])
    maxc = int((cfg.get("chunk") or {}).get("max_chars", 1200) or 1200)
    last = info["last_mtime"]
    if last:
        last_act = time.strftime("%Y-%m-%d", time.localtime(last))
        days = int(max(0.0, (time.time() - last) // 86400))
        last_s = "%s（距今 %d 天）" % (last_act, days)
    else:
        last_act, last_s = "", "未知"
    head = [
        "[源目录卡] %s" % label,
        "路径: %s" % root,
        "文件数: %d（共 %.1f MB），最后活动: %s" % (info["count"], info["bytes"] / 1048576.0, last_s),
        "说明: 冷项目只登记目录、正文未切块（文件数按可索引文档计）；需要细节时展开该源做现场索引。",
    ]
    if 0 < info["indexable"] < info["count"]:
        head.append("可索引: %d 个（展开时按现有上限最多索引前 %d 个）"
                    % (info["indexable"], min(info["indexable"], info["max_files"])))
    rows = []
    for f in info["files"][:_CARD_MAX_FILES]:
        rel_show = f["rel"]
        if len(rel_show) > 160:      # 极深路径压一压，保证每行都装得进 max_chars
            rel_show = rel_show[:80] + "…" + rel_show[-70:]
        seg = "- %s" % rel_show
        if f["title"]:
            seg += "  " + f["title"]
        if f["size"] < 1024:         # 小文件写 0.0 KB 看着像 bug
            seg += "（%d B" % f["size"]
        else:
            seg += "（%.1f KB" % (f["size"] / 1024.0)
        if f["skip"]:
            seg += "，%s" % f["skip"]
        seg += "）"
        rows.append(seg)

    def _compose(keep):
        lines = list(head)
        if not rows:
            lines.append("文件清单：空（目录里没有匹配的文档）")
            return lines
        if keep <= 0:
            lines.append("文件清单: 共 %d 个文件（卡片长度所限未逐条列出）" % info["count"])
        else:
            lines.append("文件清单（按信息量排序，最多列 %d 个）：" % keep)
            lines.extend(rows[:keep])
        if info["count"] > max(keep, 0):
            lines.append("…另有 %d 个文件" % (info["count"] - max(keep, 0)))
        return lines

    # 装块：超过 _CARD_MAX_CHUNKS 就逐步少列几个文件，直到装得下（卡片必须短）
    keep = len(rows)
    chunks = _card_pack(_compose(keep), max(200, maxc - 40))
    while len(chunks) > _CARD_MAX_CHUNKS and keep > 0:
        keep = max(0, min(keep - 1, int(keep * 0.7)))
        chunks = _card_pack(_compose(keep), max(200, maxc - 40))
    n = len(chunks)
    out = []
    for i, text in enumerate(chunks):
        if n > 1:
            text = "[源目录卡] %s · 第 %d/%d 部分\n%s" % (label, i + 1, n, text)
        out.append({"text": text, "line": i + 1,
                    "heading": "[源目录卡] %s" % label,
                    "card_files": info["count"], "card_indexable": info["indexable"],
                    "card_last_activity": last_act})
    if verbose:
        print("[vec] 冷源 %s：正文不切块，只建目录卡（%d 个文件 → %d 块）"
              % (label, info["count"], n))
    return out


# ---------------------------------------------------------------- 源级 digest（S2-6）
# 第三档源模式（mode="digest"，兼容 tier="digest"）：正文不再切块，每个可索引文件只生成
# **恰好 1 张「文件卡」**——标题 / 大纲 / 关键词并集 / 统计。
# 动机：像「机器视觉」这种 151 个文件却切出 6211 块的长正文热源，块多到检索全是同一目录的碎片；
# 文件卡把量级压到「文件数」这一档（151 块），又能答「哪个文件讲 XX」。
# 隐私：卡里只有标题/大纲（标题行）/关键词/统计，**不含任何正文片段**；
# 只有源配置 digest.include_lead=true 时才追加首段 ≤120 字。
# 复用：仍写 manifest（mtime/size/hashes）→ 复跑只重算改动文件；embcache/journal 通路与正文块相同。
_DIGEST_MAX_CHARS = 1200      # 单卡硬上限（与 chunk.max_chars 取小）
_DIGEST_READ_BYTES = 1048576  # 提词/大纲最多读 1MB：300KB 的大文件也够，不整盘读
_DIGEST_MAX_OUTLINE = 12      # 大纲最多几条标题
_DIGEST_MAX_KEYWORDS = 24
_DIGEST_KW_SCAN_BYTES = 60000     # 关键词最多几个
_DIGEST_LEAD_CHARS = 120      # digest.include_lead 时首段最多多少字
_DIGEST_REL_TAG = "[文件卡]"
# 英文停用词（少量高频词，避免关键词被 the/and 之类占位）
_DIGEST_STOP = set(
    "the and for are but not you all any can had her was one our out day get has him his how "
    "its may new now old see two who did yes yet too use way via per from into with this that "
    "these those there their they them then than what when where which while will would could "
    "should have been being does doing done also just more most some such only very each other "
    "is to of in on at by as be or an if it do so no up us we he she they them i me my".split())
# 中文 2 字 bigram 里要滤掉的虚词组合
_DIGEST_STOP_ZH = set(
    "我们 你们 他们 这个 那个 这些 那些 什么 怎么 可以 一个 一些 没有 就是 不是 因为 所以 但是 如果 "
    "然后 而且 已经 还是 这样 那样 自己 时候 现在 这里 那里 问题 需要 使用 进行 通过 以及 对于 之后 "
    "之前 同时 其中 只是 可能 应该 一样 这种 那种 一种 部分".split())
# 双字都在这里 → 纯虚字 bigram（「的分」「了的」），不进关键词表
_DIGEST_FN_CH = set("的了在和是我有就不人们也都一上到说要去你着看好这那与及等对从被把于为以很会更没它他她您"
                    "则又并或且如若将已能需让使由比按依用来做但却还只最太非未无此其才而所之")

_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]+")
_DIGEST_WORD_RE = re.compile(r"[A-Za-z][A-Za-z0-9_+#.\-]{1,}")
_DIGEST_HEAD_RE = re.compile(r"^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$")
# 大纲第 ② 档：setext 标题 = 一行标题 + 下一行全是 = 或 -
_DIGEST_SETEXT_RE = re.compile(r"^ {0,3}(?:=+|-{2,})\s*$")
_DIGEST_SETEXT_MAX_CHARS = 80
# 大纲第 ③ 档：行首编号/条目（中式章节 / 中文顿号 / 括号序号 / 阿拉伯编号）
# 阿拉伯编号 2026-11-27 收紧：纯文本 .txt 的正文里到处是「2 / ,」「0.22ms/指令」
# 「42.0% (mAP@[0.5:0.95])」「10.1109/TIM.2023.3336452.」「1. 浙江经济职业技术学院…310018;」
# 这类以数字开头的行；宽松版（数字 + 空白也算分隔符）会把它们整片塞进大纲，卡片大纲
# 变成噪声清单。现在硬规则见 _digest_numbered_text：必须以 . 、 ) 收尾、其后紧跟字母/汉字、
# 整行非空白字符 ≥4、尾巴不带逗号分号；靠空格分隔的「4 结语」「0 引言」也不再算编号行。
_DIGEST_NUM_RES = (
    re.compile(r"^第[一二三四五六七八九十百零〇两]+[章节条部分篇回讲课]"),
    re.compile(r"^[一二三四五六七八九十百]+、"),
    re.compile(r"^[（(][一二三四五六七八九十百]+[）)]"),
)
# 阿拉伯编号：行首 1–2 位数字 + 可选多级（每级 1–2 位），编号与「尾巴」分开取，
# 由 _digest_numbered_text 判断是「显式终止符」还是「多级编号 + 空白」形态。
_DIGEST_ARABIC_RE = re.compile(r"^(\d{1,2}(?:[.．]\d{1,2})*)([.．、)）]?)(.*)$")
# 编号之后必须紧跟字母/汉字（「2 / ,」「0.22ms/指令」这类数字尾巴直接出局）
_DIGEST_WORD_START_RE = re.compile(r"^[\u4e00-\u9fffA-Za-z]")
# 整行非空白字符下限：`2 / ,`（3 个）这类符号堆不算标题
_DIGEST_LINE_MIN_CHARS = 4
# 尾巴里出现这些就像正文句/作者单位行，不是章节标题
_DIGEST_TAIL_BAD_CHARS = "，,;；"
# 尾巴以这些结尾同理（`…310018;`、正文句「…标记。」）；冒号不算坏结尾（`1、最小包围矩形算子：`
# 是常见的列表项标签，卡片里保留它比丢掉有用）
_DIGEST_TAIL_BAD_END = "。，,;；、"
# 尾巴「去数字/空白/标点」后还剩几个字（CJK 与字母保留），剩太少说明是量值行
_DIGEST_TAIL_JUNK_RE = re.compile(r"[\d\s\W_]+")
_DIGEST_ITEM_MAX_CHARS = 60
# 兜底代表行（digest.outline_fallback=true 且大纲为空时用）
_DIGEST_FALLBACK_MAX_CHARS = 80


def _digest_terms(text):
    """零依赖提词：英文单词 + 中文 2 字 bigram（与 BM25 的 _qtokens 同思路，只取双字）。

    代码块/行内代码/URL 先剔掉：它们是符号噪声，进关键词只会让卡片看起来像日志。
    """
    if not text:
        return []
    t = re.sub(r"```.*?```", " ", text, flags=re.S)
    t = re.sub(r"`[^`]*`", " ", t)
    t = re.sub(r"https?://\S+", " ", t)
    out = []
    for w in _DIGEST_WORD_RE.findall(t):
        lw = w.lower().strip(".-_+#")
        if len(lw) < 2 or lw in _DIGEST_STOP or lw.isdigit():
            continue
        out.append((lw, 1.0))
    for run in _CJK_RUN_RE.findall(t):
        for i in range(len(run) - 1):
            bg = run[i:i + 2]
            if bg in _DIGEST_STOP_ZH:
                continue
            # 双字全是虚字（「的分」「了的」）直接丢；只含一个虚字的降权 —— bigram 切词
            # 必然切出「与结」「值会」这类跨词碎片，靠降权把它们挤出前 24 而不是硬造词表。
            fn = (bg[0] in _DIGEST_FN_CH) + (bg[1] in _DIGEST_FN_CH)
            if fn >= 2:
                continue
            out.append((bg, 0.45 if fn else 1.0))
        # 3/4 字词也要进候选：没有它们，bigram 碎片（准确/确率/机标）就没有「更长的词」可让位。
        # 它们不直接占预算 —— _digest_keywords 里先做覆盖率过滤（被等频的更长词覆盖就丢），
        # 只留下「最大频繁串」，例如 机器视觉 会留下，机器视 / 器视觉 被它覆盖掉。
        for n in (3, 4, 5):
            if len(run) < n:
                continue
            for i in range(len(run) - n + 1):
                ng = run[i:i + n]
                if ng in _DIGEST_STOP_ZH:
                    continue
                fn = sum(1 for ch in ng if ch in _DIGEST_FN_CH)
                if fn >= 2:
                    continue
                out.append((ng, 0.5 if fn else 1.0))
    return out


_DIGEST_CJK_WORD_RE = re.compile(r"[\u4e00-\u9fff]+")


def _is_cjk_word(w):
    """整个词都是汉字（bigram/三字词…）→ 参与子串抑制。"""
    return bool(w) and _DIGEST_CJK_WORD_RE.fullmatch(w) is not None


def _is_ascii_word(w):
    return bool(w) and all(ch < "\x80" for ch in w)


def _cjk_substrings(w, n):
    """w 里所有长度为 n 的连续子串（w 是纯汉字串，长度 >= n）。"""
    return [w[i:i + n] for i in range(len(w) - n + 1)]


def _digest_keywords(text, limit=_DIGEST_MAX_KEYWORDS):
    """按「词频 × 干净度」取 top N，再把中文 bigram 碎片压掉。

    四步（同样输入永远同样输出，索引可复现，不依赖 dict 顺序）：
    1) 打分：英文词按词频；中文 2/3/4 字串按词频 × 干净度（含虚字的降权）。
       只把**重复出现**（cnt≥2）的 3/4 字串当「长词」候选 —— 只出现一次的 n-gram
       基本都是跨词切片（像 像采集阶 / 段保证光），既不该占预算，也没资格压别人；
    2) 覆盖过滤：3 字词若存在包含它的 4/5 字高频长词（等频，或长词占它出现的一半以上），
       说明它只是那个更长串的切片（机器视 ⊂ 机器视觉、寸测量 ⊂ 尺寸测量）→ 不参与输出，
       留下「最大频繁串」；
    3) 中文 bigram 碎片抑制：bigram 若被某个 ≥3 字长词覆盖，且该长词次数**远多于**它
       （cnt[v]*2 > cnt[w]，即长词占它出现的一半以上），就丢 bigram —— 准确率 → 丢 准确/确率，
       相机标定 → 丢 机标。反过来「缺陷」这种出现得多、只是偶尔被「表面缺陷」包含的词比例
       远低于 0.5，会留下来，避免把通用概念词压没；
    4) 丢英文短词（长度 ≤2：mm / ms / id 对检索没有定位价值），排序取 top N
       （score 降序，**同分时更长的词优先**，再按词频/字典序兜底），末尾再兜一次子串抑制。
    这样 24 个词的预算花在能定位的词上，而不是同一段文字被切碎的重复切片。
    """
    # 关键词只看头部 60KB：2–5 字 n-gram 是 O(字数) 的，百万字全文会白烧时间；
    # 实测 150 文件整批从 1.5s 涨到 64s 就是因为没截断，截到 60KB 后回到 10s 量级，
    # 而关键词看头部已足够代表主题（卡片本身还有大纲与统计行兜底）。
    if len(text) > _DIGEST_KW_SCAN_BYTES:
        text = text[:_DIGEST_KW_SCAN_BYTES]
    cnt, score = {}, {}
    for w, wgt in _digest_terms(text):
        cnt[w] = cnt.get(w, 0) + 1
        score[w] = score.get(w, 0.0) + wgt
    if not cnt:
        return []
    # 只把「重复出现」的 ≥3 字串当长词：只出现一次的 n-gram 基本都是跨词切片。
    long_cjk = [w for w in cnt if _is_cjk_word(w) and 3 <= len(w) <= 5 and cnt[w] >= 2]
    covered = set()
    for v in long_cjk:
        for n in (3, 4):
            if len(v) <= n:
                continue
            for sub in _cjk_substrings(v, n):
                if cnt.get(sub) == cnt[v]:
                    covered.add(sub)    # 等频的更长串包含了它 → 它只是切片
    # （按长度枚举子串而不是两两比对：长词表几千条时 O(n²) 会吃掉整秒。）
    drops = set()
    for v in long_cjk:
        if len(v) != 3:
            continue                    # 只有「3 字串」有资格压 bigram
        for w in _cjk_substrings(v, 2):
            if cnt.get(w) is not None and cnt[v] * 2 > cnt[w]:
                drops.add(w)            # 3 字串占了这个 bigram 一半以上的出现 → 它只是切片
    # 注意：covered 的 3 字串**不进输出**，但仍然要当抑制证据 —— 「陷检测」自己是被
    # 缺陷检测 覆盖的切片，可它照样说明了 陷检 只是 缺陷检测 内部的跨词碎片。
    # 3 字碎片也要接受 4/5 字长词的覆盖判定（与 bigram 同口径）：等频只是「理想情况」，
    # 真实语料里碎片常比长词多出现几次（尺寸测量 10 次、寸测量 11 次），只判等频会漏，
    # 于是这里用 cnt[v]*2 > cnt[w] —— 长词占它出现的一半以上，剩下那几次基本是别的句子
    # 里碰巧拼出来的，仍算切片。例：寸测量/陷检测/器视觉/标识别 分别被 尺寸测量/缺陷检测/
    # 机器视觉/目标识别 压掉。
    sliced = set()
    for v in long_cjk:
        if len(v) <= 3:
            continue
        for sub in _cjk_substrings(v, 3):
            if cnt.get(sub) is not None and cnt[v] * 2 > cnt[sub]:
                sliced.add(sub)     # 3 字串是更长高频词的切片 → 不进输出、也不当补位候选
    # 「严格内部切片」：不碰长词两端的 2/3 字串（寸测量 ⊂ 尺寸测量、陷检测 ⊂ 缺陷检测、
    # 器视觉 ⊂ 机器视觉、标识别 ⊂ 目标识别、面缺 ⊂ 表面缺陷、机标 ⊂ 相机标定）永远不进
    # 输出，也不当补位候选 —— 这类串在任何句子里都不是独立词。
    # 反过来碰边界的切片（缺陷/标定/卷积 ⊂ 缺陷检测/相机标定/卷积神经网络）是真正的概念词，
    # 允许在稀疏卡补位时回来，由末道去重保证不会和更长的已选词重复。
    hard = set()
    for v in long_cjk:
        for n in (2, 3):
            if len(v) <= n + 1:
                continue
            for off in range(1, len(v) - n):
                sub = v[off:off + n]
                if cnt.get(sub) is not None and cnt[v] * 2 > cnt[sub]:
                    hard.add(sub)

    def _eligible(w):
        # 输出只收 2/3 字中文词（≥4 字的多半是整句切片，24 个词的位置留给概念词），
        # 并且必须重复出现：只出现一次的串几乎都是跨词切片（下全/么重/型权），
        # 宁可让卡上只剩 5 个真词，也不要 24 个碎片把信号稀释掉。
        if not _is_cjk_word(w):
            return True
        return len(w) <= 3 and cnt[w] >= 2

    # 入选：永久压掉的是「严格内部切片」hard（面缺/机标/寸测量）与 3 字切片
    # sliced/covered（器视觉/陷检测）；而 drops 里的 2 字串多是**碰长词边界**的
    # 概念词（缺陷 ⊂ 缺陷检测、标定 ⊂ 相机标定、卷积 ⊂ 卷积神经网络），照样允许
    # 进候选，靠末道去重保证不会和更长的已选词重复（准确率 入选 → 准确/确率 被去重）。
    items = sorted((w for w in cnt if w not in covered and w not in sliced and w not in hard
                    and _eligible(w)),
                   key=lambda w: (-score[w], -len(w), -cnt[w], w))
    def _pick(cands):
        picked = []
        for w in cands:
            if _is_ascii_word(w) and len(w) <= 2:
                continue                # ④ 英文短词直接丢
            if _is_cjk_word(w) and any(len(s) > len(w) and w in s for s in picked):
                continue                # 末尾兜底：已被入选的更长的中文词覆盖
            picked.append(w)
            if len(picked) >= limit:
                break
        return picked

    kept = _pick(items)
    if len(kept) < limit:
        # 稀疏文档兜底：干净的词凑不满 24 个时，把刚压掉的词按序补回来，免得短卡只剩
        # 三五个词反而更难检索。补位仍然先收 2 字词（更可能是真词），3 字词排在后面；
        # 并且同样跳过「已被更长的已选词包含」的碎片。候选足够的文档不会走到这里。
        taken = set(kept)
        # 补位只收「重复出现」的词：短文档里只出现一次的 bigram 几乎全是跨词切片
        # （下全/么重/型权），宁可用 5 个真词也不用 24 个碎片。
        # 永久压掉的切片（sliced/covered/hard）也不当补位候选 —— 否则稀疏卡又会冒出
        # 寸测量、器视觉、面缺 这类切片，等于把前面几步白做；drops 只压「高分垃圾」，
        # 不封杀候选，碰边界的真概念词（缺陷/标定）能在稀疏卡里回到卡上。
        pool = sorted((w for w in cnt if w not in taken and w not in sliced
                       and w not in covered and w not in hard and _eligible(w)),
                      key=lambda w: (-score[w], -len(w), -cnt[w], w))
        for want_len in (2, 3):
            for w in pool:
                if len(kept) >= limit:
                    break
                if w in taken:
                    continue
                if _is_cjk_word(w) and len(w) != want_len:
                    continue
                if _is_ascii_word(w) and len(w) <= 2:
                    continue
                if _is_cjk_word(w) and any(len(s) > len(w) and w in s for s in kept):
                    continue
                kept.append(w)
                taken.add(w)
        # 再不够就按原序把剩下的（低于截断线的干净词）补上，但碎片（sliced/covered/drops）
        # 已在 pool 里排除，这里同样跳过「更长已选词的碎片」
        for w in pool:
            if len(kept) >= limit:
                break
            if w in taken or (_is_ascii_word(w) and len(w) <= 2):
                continue
            if _is_cjk_word(w) and any(len(s) > len(w) and w in s for s in kept):
                continue
            kept.append(w)
            taken.add(w)

    # 末道去重：不管排序先后，只要某个已选项被另一个更长的已选项整体包含，就只留长的。
    # （打分更高的碎片仍可能先入选，例如 光度立 先于 光度立体。）
    if len(kept) > 1:
        keep = []
        for w in kept:
            if _is_cjk_word(w) and any(x is not w and len(x) > len(w) and w in x for x in kept):
                continue
            keep.append(w)
        kept = keep

    # 末道提升：碎片 bigram 若被某个「干净但没挤进 top N」的 3 字真词整体包含，就用更长
    # 的词换掉它（准确 → 准确率）。真实语料里 7 张卡还会剩 准确/确率，就是 准确率 排在
    # 第 25/26 名被截断；换成更长的词既消掉切片，又保住同一个概念。
    if kept:
        pool3 = sorted(v for v in items if _is_cjk_word(v) and len(v) == 3)
        promoted = []
        for w in kept:
            if _is_cjk_word(w) and len(w) == 2:
                best = None
                for v in pool3:
                    if w in v and cnt[v] * 2 > cnt[w] and (best is None or cnt[v] > cnt[best]):
                        best = v
                if best is not None and best not in kept and best not in promoted:
                    promoted.append(best)
                    continue
            promoted.append(w)
        kept = promoted
    return kept


def _digest_numbered_text(s):
    """编号行要「像标题」才返回整行，否则 None（挡住量值行、正文句、参考文献、作者单位行）。

    阿拉伯编号（2026-11-27 收紧，一行里的判定顺序）：
    ①整行非空白字符 ≥ `_DIGEST_LINE_MIN_CHARS`（4）——`2 / ,` 这种符号堆出局；
    ②必须是 `1.` `2、` `3)` 这类**显式终止符**收尾（空白不再算分隔符，`4 结语` 不再算编号行）；
    ③终止符之后必须紧跟字母/汉字（`0.22ms/指令` `42.0% (mAP…)` `10.1109/TIM…` 的尾巴以数字
      开头，出局）；
    ④尾巴里不带 `，,;；`、不以句读结尾（`1. 浙江经济职业技术学院…310018;` 是作者单位行）；
    ⑤仍要过「像标题」判据（去数字/标点后至少 2 个实义字，CJK≥2 或字母≥3）。
    中式编号（第X章 / 一、 / （一））沿用原判据，但同样受①与「像标题」约束。
    """
    if len(re.sub(r"\s+", "", s)) < _DIGEST_LINE_MIN_CHARS:
        return None
    m = _DIGEST_ARABIC_RE.match(s)
    if m:
        num, sep, rest = m.group(1), m.group(2), m.group(3)
        # (b) 无终止符但没有紧跟字母：只允许「多级编号 + 空白 + 标题」（2.2.1 摄像机），
        #     单级 + 空白（4 结语 / 0 引言 / 2 个/秒…）与数字贴单位的（0.22ms/指令）都出局。
        if not sep:
            if not rest[:1].isspace() or "." not in num and "．" not in num:
                return None
            tail = rest.strip()
        else:
            tail = rest.strip()
        if not tail or not _DIGEST_WORD_START_RE.match(tail):
            return None
        if any(ch in tail for ch in _DIGEST_TAIL_BAD_CHARS):
            return None
        if tail[-1] in _DIGEST_TAIL_BAD_END:
            return None
        return s if _digest_like_title(tail) else None
    for rx in _DIGEST_NUM_RES:
        mt = rx.match(s)
        if not mt:
            continue
        tail = s[mt.end():].strip()
        if len(tail) < 2:
            return None
        if any(ch in tail[:12] for ch in "，。；！？,;"):
            return None
        core = _DIGEST_TAIL_JUNK_RE.sub("", tail)
        if len(core) < 2:
            return None
        if not _digest_like_title(tail):
            return None
        return s
    return None


def _digest_outline_entries(text):
    """按文档顺序产出 (kind, 标题文本)，kind ∈ atx / setext / numbered。

    - atx：markdown 的 `# 标题`（1~6 级，原有能力）；
    - setext：一行标题 + 下一行全是 `=` 或 `-`（标题行非空、≤80 字；`---` 出现在空行后不误判）；
    - numbered：行首编号 —— `第X章/节/条/部分`、`一、`、`（一）`、`1.` `1.2.` `1、`（≤60 字）。
    代码围栏（``` / ~~~）里的内容一律不算，否则贴进 md 的代码会把大纲污染成代码行。
    """
    if not text:
        return
    lines = text.splitlines()
    in_fence = False
    n = len(lines)
    i = 0
    while i < n:
        raw = lines[i]
        s = raw.strip()
        if s.startswith("```") or s.startswith("~~~"):
            in_fence = not in_fence
            i += 1
            continue
        if in_fence or not s:
            i += 1
            continue
        mt = _DIGEST_HEAD_RE.match(raw)
        if mt:
            yield ("atx", re.sub(r"\s+", " ", mt.group(2)).strip())
            i += 1
            continue
        # ② setext：本行当标题、下一行是下划线（两行都吃掉，标题行不能再当编号行）
        if (i + 1 < n and len(s) <= _DIGEST_SETEXT_MAX_CHARS
                and not s.startswith(("|", ">"))
                and _DIGEST_SETEXT_RE.match(lines[i + 1])):
            yield ("setext", re.sub(r"\s+", " ", s))
            i += 2
            continue
        # ③ 编号行：限行首、限长度；纯 4 位以上数字开头的日期/编号（2026 年…）不算，
        #    「数字+单位」的量值行（1 000 / 0.000 1 / 24 G，…）也不算，见 _digest_numbered_text
        if len(s) <= _DIGEST_ITEM_MAX_CHARS and not re.match(r"^\d{4,}(?!\D*[、.．)）])", s):
            hit = _digest_numbered_text(s)
            if hit:
                yield ("numbered", re.sub(r"\s+", " ", hit))
        i += 1


def _digest_outline_kind(text, limit=_DIGEST_MAX_OUTLINE, exclude=()):
    """大纲：按 ①atx ②setext ③编号行 的优先级，取**第一档非空**的结果。

    返回 (entries, kind)；同档内去重保序、受条数上限约束；`exclude` 里的条目
    （通常是已经在「标题:」里出现过的 doc 标题）先剔掉再判「这档是否非空」——
    否则「只有一个 H1、其余用 setext」的文档会因为 atx 档只剩标题而白丢大纲。
    分档而不是混排的原因：一份文档通常只用一种标题风格，混排会把「1. 缺陷检测」
    和 `# 总览` 叠在一起，大纲看起来像两套目录拼贴。
    """
    buckets = {"atx": [], "setext": [], "numbered": []}
    skip = set(x for x in (exclude or ()) if x)
    for kind, s in _digest_outline_entries(text):
        s = (s or "").strip()
        if not s or s in skip:
            continue
        lst = buckets[kind]
        if s not in lst:
            lst.append(s)
    for kind in ("atx", "setext", "numbered"):
        if buckets[kind]:
            return buckets[kind][:limit], kind
    return [], "none"


def _digest_outline(text, limit=_DIGEST_MAX_OUTLINE):
    """兼容旧调用：只要大纲条目（kind 见 `_digest_outline_kind`）。"""
    return _digest_outline_kind(text, limit)[0]

def _digest_like_title(s):
    """像不像一行「有信息量」的标题/代表行：去掉数字/空白/标点后至少剩 2 个实义字。"""
    if not s:
        return False
    core = _DIGEST_TAIL_JUNK_RE.sub("", s)
    if len(core) < 2:
        return False
    return (len(re.findall(r"[\u4e00-\u9fff]", core)) >= 2
            or len(re.findall(r"[A-Za-z]", core)) >= 3)


def _digest_fallback_line(text):
    """兜底代表行：首个「非空、非代码围栏、非表格/引用/分隔线」的短行（≤80 字）。

    注意这是**标题性的代表行**，不是正文首段：`digest.include_lead` 的语义没动，
    正文片段依旧只能靠 include_lead 才会进卡。像 `*`、`---` 这种只剩符号的行跳过，
    继续往下找 —— 宁可回到 none，也别把一串符号当成大纲。
    """
    in_fence = False
    for raw in (text or "").splitlines():
        s = raw.strip()
        if s.startswith("```") or s.startswith("~~~"):
            in_fence = not in_fence
            continue
        if in_fence or not s:
            continue
        if s.startswith(("|", ">", "---", "+++", "#", "- ", "* ", "+ ")):
            continue
        s = re.sub(r"\s+", " ", s)
        if len(s) > _DIGEST_FALLBACK_MAX_CHARS:
            continue
        if not _digest_like_title(s):
            continue
        return s
    return ""


def _digest_title(text, path):
    """标题：首个一级标题；没有就用文件名（去扩展名）。"""
    for line in (text or "").splitlines()[:80]:
        mt = re.match(r"^\s{0,3}#\s+(.+?)\s*#*\s*$", line)
        if mt:
            s = re.sub(r"\s+", " ", mt.group(1)).strip()
            if s:
                return s[:60]
    base = os.path.splitext(os.path.basename(path))[0].strip()
    return (base or os.path.basename(path))[:60]


def _digest_lead(text):
    """首段（只给 digest.include_lead=true 时用）：跳过标题/围栏/表格/引用，取 ≤120 字。"""
    buf = []
    for line in (text or "").splitlines():
        s = line.strip()
        if not s:
            if buf:
                break
            continue
        if s.startswith(("```", "|", ">", "#", "---", "+++")):
            if buf:
                break
            continue
        buf.append(s)
        if len("".join(buf)) >= _DIGEST_LEAD_CHARS:
            break
    lead = re.sub(r"\s+", " ", " ".join(buf)).strip()
    return lead[:_DIGEST_LEAD_CHARS]


def _digest_read(path):
    """读正文用于提词/大纲（只进内存，不落盘）。

    二进制格式：docx 走已有的段落解析；pdf 不为一堆关键词去解析（依赖/耗时都不值），
    只出统计卡。解析失败一律返回 ""，卡片照样生成（宁可有卡无关键词，也不要整个文件消失）。
    """
    suffix = os.path.splitext(path)[1].lower()
    if suffix == ".docx":
        try:
            return "\n".join(_docx_paragraphs(path))
        except Exception:
            return ""
    if suffix == ".pdf":
        return ""
    try:
        with open(path, "rb") as f:
            raw = f.read(_DIGEST_READ_BYTES)
    except OSError:
        return ""
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("utf-8", "replace")


def _digest_stats_line(text, size, mtime):
    lines = (text.count("\n") + 1) if text else 0
    return "统计: %d 行，%.1f KB，最后修改 %s" % (
        lines, size / 1024.0, time.strftime("%Y-%m-%d", time.localtime(mtime)))


def build_digest_card(cfg, path, rel_now, st, include_lead=False,
                      max_outline=_DIGEST_MAX_OUTLINE, outline_fallback=True):
    """生成一张文件卡（正文不切块、不含正文片段）：返回 (card_text, title, outline_kind)。

    固定五行：`[文件卡] rel` / 标题 / 大纲 / 关键词 / 统计；总长 ≤ min(1200, chunk.max_chars)。
    超长时按「先砍首段、再砍关键词、最后砍大纲」缩到装得下，统计行永远保留。
    outline_kind ∈ atx / setext / numbered / fallback / none，供上层判断大纲质量。
    """
    maxc = min(_DIGEST_MAX_CHARS, int((cfg.get("chunk") or {}).get("max_chars", 1200) or 1200))
    text = _digest_read(path)
    title = _digest_title(text, path)
    # 大纲去掉与标题重复的那条（一级标题已经在「标题:」里，重复列一遍只是浪费预算）
    outline, outline_kind = _digest_outline_kind(text, max_outline, exclude=(title,))
    if not outline:
        # 大纲为空时用「代表行」（标题性质，不是正文首段）兜底；include_lead 语义不变
        fb = _digest_fallback_line(text) if outline_fallback else ""
        if fb and fb != title:
            outline, outline_kind = [fb], "fallback"
        else:
            outline_kind = "none"
    kws = _digest_keywords(text)
    lead = _digest_lead(text) if include_lead else ""
    if lead and lead in outline:
        lead = ""                       # 首段与（fallback）大纲是同一行时别写两遍
    stats_line = _digest_stats_line(text, st.st_size, st.st_mtime)

    def _compose(n_outline, n_kw, with_lead):
        lines = ["%s %s" % (_DIGEST_REL_TAG, rel_now), "标题: %s" % title]
        lines.append("大纲: %s" % (" / ".join(outline[:n_outline]) if n_outline > 0 and outline else "（无）"))
        lines.append("关键词: %s" % ("，".join(kws[:n_kw]) if n_kw > 0 and kws else "（无）"))
        if with_lead and lead:
            lines.append("首段: %s" % lead)
        lines.append(stats_line)
        return "\n".join(lines)

    n_outline, n_kw, with_lead = len(outline), len(kws), bool(lead)
    body = _compose(n_outline, n_kw, with_lead)
    while len(body) > maxc and (with_lead or n_kw > 0 or n_outline > 1):
        if with_lead:
            with_lead = False
        elif n_kw > 0:
            n_kw -= 1
        else:
            n_outline -= 1
        body = _compose(n_outline, n_kw, with_lead)
    if len(body) > maxc:
        # 极端长路径/超长标题：硬截断，但统计行必须完整留着
        keep = max(0, maxc - len(stats_line) - 2)
        body = body[:keep] + "…\n" + stats_line
    return body, title, outline_kind


def _chunk_estimate(path, cfg):
    """给「因 max_chunks 被跳过」的文件估块数（只看大小，不读正文）。

    文本按 UTF-8 中文约 3 字节/字、单块 ~max_chars 字估；宁可略高，不要静默当 0。
    """
    maxc = int((cfg.get("chunk") or {}).get("max_chars", 1200) or 1200)
    per = max(400, maxc * 3)
    try:
        size = os.path.getsize(path)
    except OSError:
        return 1
    return max(1, int(math.ceil(size / float(per))))


# ---------------------------------------------------------------- index io
def _load_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def _load_meta(p, serving=False):
    if not os.path.exists(p["meta"]):
        return []
    rows = []
    with open(p["meta"], encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                row = json.loads(line)
                if serving:
                    # emb 是构建/增量索引时用于生成向量的原文，hash 是增量对齐键；
                    # 常驻检索只读 vectors + 紧凑快照，从不读这两项。若先整份载入再 pop，
                    # Python/Windows 分配器常把已释放的数十 MB 留在 arena 里不归还，
                    # 所以服务必须在解析后、对象落堆前就丢弃它们。
                    row.pop("emb", None)
                    row.pop("hash", None)
                rows.append(row)
    return rows


# ---- 原子写 + 单写者锁 -------------------------------------------------------
# 审计 PY-01：以前五连写（vectors/meta/tokens/manifest/embcache）直接写最终路径，
# 而宿主侧 cancelJob 会发 SIGTERM，进程正好死在写盘中间 → 索引文件半截、下次启动读崩。
# 现在一律「写临时文件 → fsync → os.replace」：要么是旧索引，要么是新索引，不会有半截。
def _fsync_dir(path):
    try:
        fd = os.open(path, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def _tmp_path(path):
    return "%s.tmp-%d" % (path, os.getpid())


def atomic_write_text(path, text):
    tmp = _tmp_path(path)
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    _fsync_dir(os.path.dirname(path) or ".")


def atomic_write_bytes(path, write_fn):
    """write_fn(fileobj) 负责把内容写进临时文件，写好后再原子替换。"""
    tmp = _tmp_path(path)
    try:
        with open(tmp, "wb") as f:
            write_fn(f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass
    _fsync_dir(os.path.dirname(path) or ".")


def text_writer(text):
    """给 atomic_write_group 用：把一段文本包成「往二进制文件里写」的函数。"""
    payload = text.encode("utf-8")
    return lambda f: f.write(payload)


def atomic_write_group(items):
    """items: [(path, write_fn)]。

    先把所有临时文件写完并 fsync，最后连续 os.replace。索引是 5 个文件一组，
    逐个「写完就换」会留下几毫秒的「新旧混搭」窗口；集中替换把这个窗口压到微秒级。
    """
    tmps = []
    try:
        for path, write_fn in items:
            tmp = _tmp_path(path)
            with open(tmp, "wb") as f:
                write_fn(f)
                f.flush()
                os.fsync(f.fileno())
            tmps.append((tmp, path))
        for tmp, path in tmps:
            os.replace(tmp, path)
    finally:
        for tmp, _ in tmps:
            if os.path.exists(tmp):
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
    for path, _ in items:
        _fsync_dir(os.path.dirname(path) or ".")


# ---- 断点续算 journal（S1-1）-------------------------------------------------
# 现场：大源全量索引跑到第 N 个文件被宿主超时/被杀，以前是「五连写全有或全无」，
# 下次只能从零重算 —— 几十分钟白跑。现在每算完一批 embedding 就往 append-only 的
# embed.journal 追加定长记录并 flush（进程被杀不丢已算向量，掉电最多丢一个 fsync 窗口），
# 下次 build_index 先回灌：sha1 命中的向量直接复用，不再过模型。
#
# 文件格式（整数一律 little-endian；定长记录可直接 seek 到第 n 条）：
#   header:  b"VMJRNL1\n"                     9B   魔数（换格式就换这个）
#            {json} + b"\n"                   变长 自描述头：dim / 模型指纹 / 记录长度 / 哈希口径
#   record:  b"VJ1:"            4B   记录魔数
#            crc32               4B   覆盖「sha1(40B) + 向量(dim*4B)」→ 丢弃「写到一半被杀」的尾巴
#            sha1 原文           40B  ASCII 全量 sha1（消费时取前 20 位，与 sha1() 同口径）
#            float32 向量        dim*4B  embed_texts 口径（已按行 L2 归一化）
#   定长 = 48 + dim*4 = 4144B（dim=1024）。
JOURNAL_MAGIC = b"VMJRNL1\n"
JOURNAL_REC_MAGIC = b"VJ1:"
JOURNAL_MAX_BYTES = 300 * 1024 * 1024     # 超了在打开/收尾时轮转（只留最近一半）
JOURNAL_MAX_RECORDS = 50000
FINGERPRINT_MAX_FILES = 5000               # 模型目录内参与指纹的文件数上限（防病态目录扫爆）


class _JournalIncompatible(Exception):
    """journal 头对不上（换 dim / 换模型 / 格式化）→ 旧记录全部作废。"""


def _model_fingerprint(cfg):
    """embedding 模型指纹 = 模型「目录内文件组」的 sha1（**不看目录自身 mtime**）。

    旧实现只 stat 模型目录本身（path+size+mtime_ns），两个方向都错（task-9 F1.4 实测）：
      · 原地等长改写目录内权重文件 → 目录的 size/mtime 完全不变 → 指纹不变 → journal 把
        上一代模型的向量当成新的复用，检索静默降质；
      · 反向只 os.utime 目录（一个文件都没动）→ 指纹变 → 整份 journal 白丢。
    现在把「绝对路径 + 目录内每个文件的 (相对路径, 大小, mtime_ns)」排序后算 sha1：
    任何文件内容/时间戳变了 → 指纹变（journal 作废）；只动目录 → 指纹不变（journal 保留）。
    只读 stat 不读内容：1.2GB 权重的字节哈希每轮都算太贵（会把索引 IO 预算吃穿）。
    返回值刻意做小（{"digest": 40B hex, "n": 文件数}），header JSON 仍 180B，不撑大 journal 头。
    """
    path = str(((cfg.get("models") or {}).get("embed") or ""))
    h = hashlib.sha1()
    n = 0
    try:
        if not path:
            raise OSError("未配置 models.embed")
        ap = os.path.abspath(path)
        h.update(("path=%s\n" % ap).encode("utf-8"))
        if os.path.isdir(ap):
            items = []
            for dirpath, dirnames, filenames in os.walk(ap):
                dirnames.sort()
                for fn in filenames:
                    fp_ = os.path.join(dirpath, fn)
                    try:
                        st = os.stat(fp_)
                    except OSError:
                        continue                     # 正在被替换的文件：跳过，下次再算
                    rel = os.path.relpath(fp_, ap).replace(os.sep, "/")
                    items.append((rel, int(st.st_size), int(st.st_mtime_ns)))
            items.sort()
            for rel, size, mtime_ns in items[:FINGERPRINT_MAX_FILES]:
                h.update(("%s\t%d\t%d\n" % (rel, size, mtime_ns)).encode("utf-8"))
            n = len(items)
            if n > FINGERPRINT_MAX_FILES:            # 病态目录（指着盘符根）也不至于每轮扫爆
                h.update(b"truncated\n")
        else:
            st = os.stat(ap)                         # 单文件模型（.bin/.gguf）：直接按文件指纹
            h.update(("file\t%d\t%d\n" % (int(st.st_size), int(st.st_mtime_ns))).encode("utf-8"))
            n = 1
    except OSError:
        h.update(b"missing\n")                       # 路径不存在：不静默复用（宁作废不灌错向量）
    return {"digest": h.hexdigest(), "n": n}


class EmbedJournal(object):
    """append-only 向量日志。任何 IO 异常都只降级（ok=False），绝不拖垮索引。"""

    def __init__(self, path, dim, model=None, verbose=False):
        self.path = path
        self.dim = int(dim)
        self.rec_size = 48 + self.dim * 4
        self.model = model or {}
        self.verbose = verbose
        self.f = None
        self.offsets = {}          # sha1[:20] -> 记录偏移（重复 hash 后者覆盖前者 = 后写的更新）
        self.count = 0
        self.header_bytes = 0
        self.written = 0           # 本进程追加的条数
        self.ok = False

    # -- 内部 ------------------------------------------------------------
    def _warn(self, msg):
        if self.verbose:
            print("[vec] journal 降级：%s" % msg)

    def _header(self):
        # pid 只是现场线索（谁写的这份 journal）：单写者由 index_lock 保证，所以 pid 不参与
        # 兼容性判定（D2 最小版），也就能给「并发首次 open 失败」留一条可查的悼词。
        meta = {"format": 1, "dim": self.dim, "rec": self.rec_size, "pid": os.getpid(),
                "hash": "sha1hex40", "dtype": "float32-le", "model": self.model}
        return JOURNAL_MAGIC + (json.dumps(meta, ensure_ascii=False, sort_keys=True) + "\n").encode("utf-8")

    def _write_fresh(self):
        hdr = self._header()
        atomic_write_bytes(self.path, lambda f: f.write(hdr))
        self.header_bytes = len(hdr)
        self.offsets, self.count = {}, 0

    def _scan(self):
        """校验头 + 逐条校验 crc；顺手截掉尾巴上的半条/坏记录（否则以后的 append 会被坏尾巴挡住）。
        返回 "oversize" 表示该轮转了，None 表示正常。"""
        size = os.path.getsize(self.path)
        # 单写者由 index_lock 保证，所以这里不需要按「写者 pid 变没变」分情况：任何半条/坏记录
        # 都由定长 + 记录魔数 + crc32 三段校验挡住，只按**完整记录**截尾即可（D2：注释说明，
        # 不额外加状态机）。头里的 pid 只用于事后定位是哪个进程写的。
        with open(self.path, "rb") as fh:
            if fh.read(len(JOURNAL_MAGIC)) != JOURNAL_MAGIC:
                raise _JournalIncompatible("魔数不对")
            try:
                meta = json.loads(fh.readline().decode("utf-8"))
            except Exception:
                raise _JournalIncompatible("头不是合法 JSON")
            if int(meta.get("dim") or 0) != self.dim:
                raise _JournalIncompatible("dim 变了（journal=%s 当前=%s）" % (meta.get("dim"), self.dim))
            if self.model and meta.get("model") and meta["model"] != self.model:
                raise _JournalIncompatible("embedding 模型变了（journal=%s 当前=%s）"
                                           % ((meta.get("model") or {}).get("digest", "?")[:12],
                                              (self.model or {}).get("digest", "?")[:12]))
            if int(meta.get("rec") or 0) != self.rec_size:
                raise _JournalIncompatible("记录长度对不上")
            self.header_bytes = fh.tell()
            good = self.header_bytes
            offsets, count = {}, 0
            while True:
                off = fh.tell()
                buf = fh.read(self.rec_size)
                if len(buf) < self.rec_size:
                    break                                  # 尾巴半条（写记录途中被杀）
                if buf[:4] != JOURNAL_REC_MAGIC:
                    break
                payload = buf[8:]
                if (zlib.crc32(payload) & 0xFFFFFFFF) != struct.unpack("<I", buf[4:8])[0]:
                    break                                  # 坏记录 → 从这里截断
                try:
                    h = payload[:40].decode("ascii")[:20]
                except UnicodeDecodeError:
                    break
                offsets[h] = off                            # 后写的覆盖先写的
                count += 1
                good = off + self.rec_size
        self.offsets, self.count = offsets, count
        if size != good:                                   # 幂等清理：只截我们自己写坏的尾巴
            try:
                with open(self.path, "r+b") as fh:
                    fh.truncate(good)
                    fh.flush()
                    os.fsync(fh.fileno())
                if self.verbose:
                    print("[vec] journal 截掉坏尾巴 %d 字节" % (size - good))
            except OSError as e:
                self._warn("截断坏尾巴失败：%s" % e)
        if good > JOURNAL_MAX_BYTES or count > JOURNAL_MAX_RECORDS:
            return "oversize"
        return None

    def _rotate(self, reason):
        """超上限：只保留最近一半记录（流式拷贝，不把 300MB 读进内存）。"""
        try:
            size = os.path.getsize(self.path)
        except OSError:
            return
        n = max(0, (size - self.header_bytes) // self.rec_size)
        keep_n = max(1000, n // 2)
        start = self.header_bytes + max(0, n - keep_n) * self.rec_size
        hdr = self._header()
        src_path = self.path

        def w(f):
            f.write(hdr)
            if start >= size:
                return
            with open(src_path, "rb") as src:
                src.seek(start)
                left = size - start
                while left > 0:
                    chunk = src.read(min(1 << 20, left))
                    if not chunk:
                        break
                    f.write(chunk)
                    left -= len(chunk)

        atomic_write_bytes(self.path, w)
        if self.verbose:
            print("[vec] journal 轮转（%s）：%d 条 → 最多 %d 条" % (reason, n, keep_n))
        self._scan()

    def _cleanup_tmps(self):
        """幂等清理：轮转时被杀留下的 embed.journal.tmp-*（只清 10 分钟前的）。"""
        base = os.path.dirname(self.path) or "."
        pre = os.path.basename(self.path) + ".tmp-"
        now = time.time()
        try:
            names = os.listdir(base)
        except OSError:
            return
        for n in names:
            if not n.startswith(pre):
                continue
            fp = os.path.join(base, n)
            try:
                if now - os.path.getmtime(fp) > 600:
                    os.unlink(fp)
            except OSError:
                pass

    # -- 对 build_index 的接口 -------------------------------------------
    def open(self):
        try:
            self._cleanup_tmps()
            state = None
            if os.path.exists(self.path):
                try:
                    state = self._scan()
                except _JournalIncompatible as e:
                    if self.verbose:
                        print("[vec] journal 作废（%s），从空的开始" % e)
                    self._write_fresh()
            else:
                self._write_fresh()
            if state == "oversize":
                self._rotate("打开时超上限")
            self.f = open(self.path, "ab")
            self.ok = True
        except Exception as e:
            self._warn("打开失败：%s" % e)
            self.ok = False
        return self

    def append(self, texts, vecs):
        """追加一批 (原文, 向量)；返回写入条数。"""
        if not self.ok or self.f is None:
            return 0
        try:
            blob = bytearray()
            for t, v in zip(texts, vecs):
                arr = np.asarray(v, dtype="<f4").reshape(-1)
                if arr.size != self.dim:
                    continue
                payload = hashlib.sha1(t.encode("utf-8")).hexdigest().encode("ascii") + arr.tobytes()
                blob += JOURNAL_REC_MAGIC + struct.pack("<I", zlib.crc32(payload) & 0xFFFFFFFF) + payload
            if not blob:
                return 0
            self.f.write(blob)
            self.f.flush()                 # flush 就够扛「进程被杀」：kill 不会丢 OS 页缓存
            n = len(blob) // self.rec_size
            self.written += n
            self.count += n
            # SVC-④：每批都 fsync（以前每 16 批才 fdatasync，掉电最多退 15 批）。
            # journal 记录 4,144B/块、一批 32 块 ≈ 132KB，fsync 开销相对 3s 嵌入可忽略。
            try:
                os.fsync(self.f.fileno())
            except OSError:
                pass
            return n
        except Exception as e:
            self._degrade("追加失败：%s" % e)
            return 0

    def fetch(self, hashes):
        """按 sha1[:20] 取回向量（只取命中的）。"""
        out = {}
        if not self.ok or not hashes:
            return out
        try:
            with open(self.path, "rb") as fh:
                for h in hashes:
                    off = self.offsets.get(h)
                    if off is None:
                        continue
                    fh.seek(off)
                    buf = fh.read(self.rec_size)
                    if len(buf) != self.rec_size or buf[:4] != JOURNAL_REC_MAGIC:
                        continue
                    out[h] = np.frombuffer(buf, dtype="<f4", count=self.dim, offset=48).astype(np.float32)
        except Exception as e:
            self._degrade("回灌失败：%s" % e)
        return out

    def finish(self, absorbed):
        """索引（含 embcache）成功落地之后才允许调用：本次已被 embcache 吸收的条目摘掉，
        没吸收的（例如 --only 只建了一个源）原样留下继续续算。失败路径不调用 = 不截断，宁多留不丢。"""
        if not self.ok:
            return
        try:
            self.close()
            drop = set(absorbed or ())
            if not self.offsets and not self.written:
                return                       # 本来没有历史、这次也没算新东西 → 无需动文件
            if not (set(self.offsets) - drop):
                self._write_fresh()                  # 全吸收了 → 回到空 journal（幂等）
                return
            self._rewrite(drop)
            if self.count > JOURNAL_MAX_RECORDS:
                self._rotate("收尾时仍超上限")
        except Exception as e:
            self._warn("收尾失败（journal 保留原状）：%s" % e)

    def _rewrite(self, drop):
        """流式重写：只留 hash 不在 drop 里的记录。"""
        hdr = self._header()
        src_path = self.path
        hdr_bytes = self.header_bytes

        def w(f):
            f.write(hdr)
            with open(src_path, "rb") as src:
                src.seek(hdr_bytes)
                left = os.path.getsize(src_path) - hdr_bytes
                buf = bytearray()
                while left > 0:
                    chunk = src.read(min(self.rec_size * 512, left))
                    if not chunk:
                        break
                    left -= len(chunk)
                    buf += chunk
                    while len(buf) >= self.rec_size:
                        rec = bytes(buf[:self.rec_size])
                        del buf[:self.rec_size]
                        try:
                            h = rec[8:48].decode("ascii")[:20]
                        except UnicodeDecodeError:
                            continue
                        if h not in drop:
                            f.write(rec)

        atomic_write_bytes(src_path, w)
        self._scan()

    def _degrade(self, msg):
        self._warn(msg)
        self.ok = False
        try:
            if self.f is not None:
                self.f.close()
        except Exception:
            pass
        self.f = None

    def close(self):
        try:
            if self.f is not None:
                self.f.flush()
                os.fsync(self.f.fileno())
        except Exception:
            pass
        try:
            if self.f is not None:
                self.f.close()
        except Exception:
            pass
        self.f = None


def _journal_open(p, dim, cfg, verbose=False):
    """按 config.index.journal 决定是否启用（默认 true；false = 完全旧路径）。"""
    if (cfg.get("index") or {}).get("journal", True) is False:
        return None
    jr = EmbedJournal(p["journal"], dim, model=_model_fingerprint(cfg), verbose=verbose)
    jr.open()
    if not jr.ok:
        return None
    if verbose:
        extra = "，已有 %d 条可复用" % jr.count if jr.count else ""
        print("[vec] 断点续算 journal：%s%s" % (os.path.basename(jr.path), extra))
    return jr


# ---- 单写者锁（S1-3：心跳判活）-----------------------------------------------
# 旧实现只看 mtime：持锁进程被宿主重启连带杀掉后，锁要干等 stale_sec(1800s) 才过期，
# 期间索引一点就 IndexBusy（2026-11-26 实测：12:39:46 的死锁让 12:47 的新实例 20s 内失败退出）。
# 现在持锁期间起心跳线程，每 15s 刷新 mtime 并重写 pid+时间戳；判活规则：
#   · 锁里的 pid 已不存在          → 死锁，立刻可抢（taskkill /F 后实测 0.x s）
#   · mtime 超过 90s 没刷新        → 死锁，可抢（进程还活着但心跳停了/卡死）
#   · pid 读不出来（老/坏锁文件）  → 只看 mtime，同上；stale_sec 仍作兜底上限
# 抢占写 warning（stderr + data_dir/logs/index.log），便于事后排查「锁被抢过」。
LOCK_HEARTBEAT_SEC = 15
LOCK_DEAD_SEC = 90


def _pid_alive(pid):
    """进程是否还活着。True/False；判不出来（没写 pid）返回 None。

    注意 Windows 上绝不能用 os.kill(pid, 0)：Python 文档明说非 CTRL_* 信号会直接
    TerminateProcess 把人家杀了。这里用 OpenProcess + GetExitCodeProcess。
    打不开句柄时：ACCESS_DENIED(5) 说明进程在（权限不够）→ 当活着；其它 → 当死了。
    """
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return None
    if pid <= 0:
        return None
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes

            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.OpenProcess.restype = wintypes.HANDLE
            k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            k32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
            k32.CloseHandle.argtypes = [wintypes.HANDLE]
            h = k32.OpenProcess(0x1000, False, pid)      # PROCESS_QUERY_LIMITED_INFORMATION
            if not h:
                return ctypes.get_last_error() == 5       # 5 = ACCESS_DENIED → 进程还在
            try:
                code = wintypes.DWORD()
                if not k32.GetExitCodeProcess(h, ctypes.byref(code)):
                    return True
                return code.value == 259                      # STILL_ACTIVE
            finally:
                k32.CloseHandle(h)
        except Exception:
            return None
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except OSError:
        return True


class IndexBusy(RuntimeError):
    pass


class index_lock(object):
    """进程级单写者锁：两个索引进程同时写同一份索引会互相覆盖（审计 PY-01/PY-04）。

    心跳 + pid 判活见上面 LOCK_* 注释；stale_sec 参数保持兼容（旧调用方传更小值时以它为准）。
    """

    def __init__(self, p, stale_sec=1800, heartbeat_sec=LOCK_HEARTBEAT_SEC, dead_sec=LOCK_DEAD_SEC):
        self.path = os.path.join(p["dir"], "index.lock")
        self.log_dir = os.path.dirname(p.get("log") or "") or p["dir"]
        self.stale_sec = float(stale_sec)
        self.heartbeat_sec = float(heartbeat_sec)
        # stale_sec 兼容：旧调用方如果传得比 90s 还小，就按它的口径判老（不能比以前更迟钝）
        self.dead_sec = min(float(dead_sec), self.stale_sec)
        self.pid = os.getpid()
        self.held = False
        self.beats = 0
        self._stop = threading.Event()
        self._thr = None

    # -- 小工具 ----------------------------------------------------------
    def _payload(self):
        return ("%d %s beat=%d\n" % (self.pid, time.strftime("%Y-%m-%d %H:%M:%S"),
                                     int(time.time()))).encode("utf-8")

    def _read(self):
        """返回 (pid, 原文, mtime 年龄)；锁文件不在返回 None；pid=0 表示读不出。"""
        try:
            st = os.stat(self.path)
        except OSError:
            return None
        try:
            with open(self.path, "rb") as f:
                text = f.read(256).decode("utf-8", "replace")
        except OSError:
            text = ""
        parts = text.split()
        try:
            pid = int(parts[0]) if parts else 0
        except ValueError:
            pid = 0
        return pid, text.strip(), time.time() - st.st_mtime

    def _warn(self, msg):
        line = "[vec] WARNING 索引锁：%s（锁文件 %s）" % (msg, self.path)
        print(line, file=sys.stderr)
        try:
            os.makedirs(self.log_dir, exist_ok=True)
            with open(os.path.join(self.log_dir, "index.log"), "a", encoding="utf-8") as f:
                f.write("%s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), line))
        except Exception:
            pass

    def _try_create(self):
        """O_CREAT|O_EXCL 建锁并写入 pid+时间戳。成功返回 True。"""
        import errno

        try:
            fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except OSError as exc:
            if exc.errno == errno.EEXIST:
                return False
            raise
        try:
            os.write(fd, self._payload())
            os.fsync(fd)
        finally:
            os.close(fd)
        self.held = True
        return True

    def _judge(self):
        """(dead, pid, age, reason)；锁消失返回 None。"""
        info = self._read()
        if info is None:
            return None
        pid, _text, age = info
        alive = _pid_alive(pid) if pid else None
        if alive is False:
            return True, pid, age, "锁里的 pid=%d 已不存在" % pid
        if alive is True and age <= self.dead_sec:
            return False, pid, age, "pid=%d 活着，%.0fs 前刷新" % (pid, age)
        if age > self.dead_sec:
            return True, pid, age, "锁 %.0fs 未刷新（>%ds，心跳已停）" % (age, int(self.dead_sec))
        return False, pid, age, "pid 未知，锁 %.0fs 内刷新过" % age

    def _steal(self, pid, age, reason):
        """抢占死锁：先把旧锁原子 rename 走（并发抢占只有一个能成功），再 O_EXCL 建新锁。"""
        grave = "%s.stale-%d-%d" % (self.path, self.pid, int(time.time() * 1000))
        try:
            os.replace(self.path, grave)
        except OSError:
            return False                       # 别人先抢走了
        try:
            if not self._try_create():
                return False                   # 又有人抢先建了锁
            self._warn("抢占死锁（%s；原 pid=%s，已 %.0fs 未刷新）" % (reason, pid or "?", age))
            return True
        finally:
            try:
                os.unlink(grave)               # 我们自己的临时产物
            except OSError:
                pass

    def _cleanup_graves(self):
        """幂等清理：上次抢占时被杀留下的 index.lock.stale-*（只清 10 分钟前的）。"""
        base = os.path.dirname(self.path) or "."
        pre = os.path.basename(self.path) + ".stale-"
        now = time.time()
        try:
            names = os.listdir(base)
        except OSError:
            return
        for n in names:
            if not n.startswith(pre):
                continue
            fp = os.path.join(base, n)
            try:
                if now - os.path.getmtime(fp) > 600:
                    os.unlink(fp)
            except OSError:
                pass

    # -- 生命周期 --------------------------------------------------------
    def __enter__(self):
        self._cleanup_graves()
        for _ in range(2):
            if self._try_create():
                self._start_beat()
                return self
            info = self._judge()
            if info is None:
                continue                       # 锁刚好消失了 → 再试一次创建
            dead, pid, age, reason = info
            if not dead:
                raise IndexBusy("已有索引进程在写（锁 %s，%s）；等它结束，或确认无进程后删掉这个锁文件"
                                % (self.path, reason))
            if self._steal(pid, age, reason):
                self._start_beat()
                return self
        raise IndexBusy("索引锁争抢失败（%s）；稍后重试或确认无进程后删掉这个锁文件" % self.path)

    def _start_beat(self):
        self._stop.clear()
        self._thr = threading.Thread(target=self._beat, name="index-lock-beat", daemon=True)
        self._thr.start()

    def _beat(self):
        while not self._stop.wait(self.heartbeat_sec):
            try:
                info = self._read()
                if info is None or info[0] != self.pid:
                    return                     # 锁没了/已经不是我们的 → 别再给对方续命
                with open(self.path, "r+b") as f:
                    f.seek(0)
                    f.write(self._payload())
                    f.truncate()
                    f.flush()
                os.utime(self.path, None)
                self.beats += 1
            except OSError:
                return
            except Exception:
                pass

    def __exit__(self, *exc):
        if self.held:
            self._stop.set()
            if self._thr is not None:
                self._thr.join(2.0)
                self._thr = None
            info = self._read()
            # 只有锁里还是我们的 pid 才删（被抢过就别删别人的锁）
            if info is not None and info[0] == self.pid:
                try:
                    os.unlink(self.path)
                except OSError:
                    pass
            self.held = False
        return False


def load_index(cfg, serving=False):
    p = paths(cfg)
    if not os.path.exists(p["vectors"]) or not os.path.exists(p["meta"]):
        raise RuntimeError("索引还不存在，先跑：python vsearch.py index")
    meta = _load_meta(p, serving=serving)
    vec = np.load(p["vectors"])
    ch = _load_json(p["tokens"], {}).get("ch", [])
    if len(meta) != len(vec) or len(ch) != len(meta):
        raise RuntimeError("索引文件不一致（meta=%d vectors=%d tokens=%d）；先重跑 index 通常自愈，--force 是兜底"
                           % (len(meta), len(vec), len(ch)))
    return {"meta": meta, "vectors": vec, "ch": ch}


# ---------------------------------------------------------------- bm25
def _norm(s):
    return re.sub(r"[\s\W_]+", "", s.lower())


def _qtokens(qch):
    """字符 + 双字（对中文够用，且零依赖）"""
    return list(qch) + [qch[i:i + 2] for i in range(len(qch) - 1)]


# 查询里的"标识符"（符号名、类名、函数名）。代码块里 blocks 带 `路径 · 语言 · kind name`，
# 所以「XX 在哪定义的」这类问题靠字面命中比纯语义稳。实测（10 道代码题）基线 R@1 只有 10%，
# 加这个加成后大幅提升——见 evals/probe_code.py。
_IDENT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]{2,}")
_IDENT_STOP = {
    "class", "func", "function", "def", "const", "type", "interface", "enum", "struct",
    "var", "let", "new", "public", "private", "static", "async", "await", "return",
    "the", "and", "for", "with", "code", "file", "files", "line", "lines", "where",
    "what", "which", "how", "does", "did", "this", "that", "from", "into", "dsh",
    "python", "javascript", "typescript", "lua", "csharp", "gdscript", "json", "html",
}


def _query_idents(query):
    """抽出查询里可能是符号名的词（小写、去停用词、去纯数字）。"""
    out = []
    for tok in _IDENT_RE.findall(query or ""):
        low = tok.lower()
        if low in _IDENT_STOP or low.isdigit():
            continue
        if low not in out:
            out.append(low)
    return out[:6]


class BM25:
    def __init__(self, docs_ch, k1=1.5, b=0.75):
        self.k1, self.b = k1, b
        self.docs = docs_ch
        self.N = len(docs_ch)
        dfs = {}
        lens = []
        for d in docs_ch:
            toks = set(_qtokens(d))
            for t in toks:
                dfs[t] = dfs.get(t, 0) + 1
            lens.append(len(d))
        self.df = dfs
        self.avgdl = (sum(lens) / self.N) if self.N else 1.0

    def scores(self, query):
        q = _norm(query)
        sc = np.zeros(self.N, dtype=np.float32)
        if not q:
            return sc
        # 词项按固定顺序累加，避免 set 的哈希顺序引入 float32 末位差（影响并列名次）。
        for t in sorted(set(_qtokens(q))):
            df = self.df.get(t)
            if not df:
                continue
            idf = math.log(1 + (self.N - df + 0.5) / (df + 0.5))
            for i, d in enumerate(self.docs):
                c = d.count(t)
                if c:
                    dl = len(d)
                    sc[i] += idf * c * (self.k1 + 1) / (c + self.k1 * (1 - self.b + self.b * dl / self.avgdl))
        return sc


def _doc_token_counts(d):
    """和旧 BM25 完全同口径的单文档词频：单字按字符计数、双字按非重叠子串计数。

    旧实现在打分时对每个词项调用 d.count(t)：单字计数与 Counter(d) 相同；双字
    除 c+c 外不会自重叠，普通 dict 统计相邻二元组即可；c+c 的非重叠次数等于每个
    c 连续段长度 // 2，须在统计后单独改正（例如 aaa 的 aa 是 1，不是 2）。
    """
    if not d:
        return {}
    counts = {t: int(c) for t, c in Counter(d).items()}
    if len(d) < 2:
        return counts
    big = {}
    prev = d[0]
    for ch in d[1:]:
        bg = prev + ch
        big[bg] = big.get(bg, 0) + 1
        prev = ch
    fixes = {}
    i, n = 0, len(d)
    while i < n:
        j = i + 1
        while j < n and d[j] == d[i]:
            j += 1
        if j - i >= 2:
            key = d[i] + d[i]
            fixes[key] = fixes.get(key, 0) + (j - i) // 2
        i = j
    for key, val in fixes.items():
        big[key] = val
    counts.update(big)
    return counts


def _manifest_mtimes(manifest):
    """(src, rel) -> mtime_ns。旧版只按 rel 建表，不同源同相对路径会互相覆盖。"""
    out = {}
    for entry in (manifest or {}).values():
        if not isinstance(entry, dict):
            continue
        src, rel, ns = entry.get("src"), entry.get("rel"), entry.get("mtime_ns")
        if src is not None and rel and ns:
            try:
                out[(str(src), str(rel))] = int(ns)
            except (TypeError, ValueError):
                pass
    return out


class SparseSnapshot:
    """全索引只构建一次的只读 BM25 快照（紧凑倒排，不含每项 Python 对象）。

    子集口径与旧实现一致：df/N/avgdl 都按本次允许源集合重算，不是全局打分后过滤。
    """

    def __init__(self, idx, manifest=None):
        meta, vec, ch = idx["meta"], idx["vectors"], idx["ch"]
        self.N = len(ch)
        self.N_total = len(ch)
        self.dl = np.fromiter((len(d) for d in ch), dtype=np.int32, count=self.N)
        self.avgdl = float(self.dl.mean()) if self.N else 1.0
        self.lower_texts = [((m.get("heading") or "") + " " + (m.get("text") or "")).lower()
                            for m in meta]
        # 显式并列键的二级顺序：(-score 之外) 按 rel/line/全局块号升序。
        def _sec_key(i):
            m = meta[i]
            try:
                line = int(m.get("line") or 0)
            except (TypeError, ValueError):
                line = 0
            return (str(m.get("rel") or ""), line, i)
        self.secondary_order = np.asarray(sorted(range(self.N), key=_sec_key), dtype=np.int64)
        src_map, src_ids = {}, np.empty(self.N, dtype=np.int32)
        for i, m in enumerate(meta):
            key = str(m.get("src") or "")
            sid = src_map.get(key)
            if sid is None:
                sid = len(src_map)
                src_map[key] = sid
            src_ids[i] = sid
        self.src_map = src_map
        self.src_ids = src_ids
        self.mtimes = _manifest_mtimes(manifest)

        # 第一遍：词项 -> id，同时统计文档频率；词表仅为构建期临时使用。
        terms, dfs = {}, []
        for d in ch:
            cnt = _doc_token_counts(d)
            for t in cnt:
                tid = terms.get(t)
                if tid is None:
                    tid = len(dfs)
                    terms[t] = tid
                    dfs.append(0)
                dfs[tid] += 1
        v = len(dfs)
        offsets = np.zeros(v + 1, dtype=np.int64)
        if v:
            np.cumsum(np.asarray(dfs, dtype=np.int64), out=offsets[1:])
        total = int(offsets[-1])
        doc_ids = np.empty(total, dtype=np.uint32)
        tfs = np.empty(total, dtype=np.uint32)
        write = offsets[:-1].copy() if v else np.zeros(0, dtype=np.int64)
        # 第二遍：按倒排偏移回填 (doc_id, tf)，扁平数组无逐项对象开销。
        for i, d in enumerate(ch):
            cnt = _doc_token_counts(d)
            for t, c in cnt.items():
                tid = terms[t]
                pos = int(write[tid])
                doc_ids[pos] = i
                tfs[pos] = c
                write[tid] = pos + 1
        self.terms = terms
        self.offsets = offsets
        self.doc_ids = doc_ids
        self.tfs = tfs

    def mask_for(self, allow):
        """allow 为空/None = 不限制来源（返回 None）；未知来源返回全 False。"""
        if not allow:
            return None
        ids = sorted({self.src_map[s] for s in allow if s in self.src_map})
        if not ids:
            return np.zeros(self.N, dtype=bool)
        return np.isin(self.src_ids, np.asarray(ids, dtype=np.int32))

    def scores_for(self, query, mask=None):
        """返回全局长度 float32 分数数组（不允许的块保持 0），与旧 BM25 同公式。"""
        sc = np.zeros(self.N, dtype=np.float32)
        q = _norm(query)
        if not q or not self.N:
            return sc
        if mask is not None:
            n_scope = int(mask.sum())
            if n_scope <= 0:
                return sc
            avgdl = float(self.dl[mask].mean())
        else:
            n_scope = self.N
            avgdl = self.avgdl
        if avgdl <= 0:
            avgdl = 1.0
        k1, b = 1.5, 0.75
        for t in sorted(set(_qtokens(q))):
            tid = self.terms.get(t)
            if tid is None:
                continue
            s, e = int(self.offsets[tid]), int(self.offsets[tid + 1])
            docs = self.doc_ids[s:e]
            tf = self.tfs[s:e]
            if mask is not None:
                keep = mask[docs]
                if not keep.any():
                    continue
                docs = docs[keep]
                tf = tf[keep]
            df = int(docs.size)
            idf = math.log(1 + (n_scope - df + 0.5) / (df + 0.5))
            c = tf.astype(np.float32)
            dl = self.dl[docs].astype(np.float32)
            contrib = (idf * c * (k1 + 1) /
                       (c + k1 * (1 - b + b * dl / avgdl))).astype(np.float32)
            sc[docs] += contrib
        return sc


# ---------------------------------------------------------------- build
def _src_of_path(cfg, path):
    """最长前缀匹配，把绝对路径归到某个源（与 rel() 同口径）。"""
    ap = os.path.abspath(path)
    best = None
    for src in all_sources(cfg):
        r = os.path.abspath(src["root"])
        if (ap == r or ap.startswith(r + os.sep)) and (best is None or len(r) > len(best[0])):
            best = (r, src)
    return best[1] if best else None


def _norm_abs(p):
    """规范化绝对路径（realpath + normcase），--files 的前缀匹配统一用它。"""
    try:
        return os.path.normcase(os.path.realpath(os.path.abspath(p)))
    except OSError:
        return os.path.normcase(os.path.abspath(p))


def _files_scope(cfg, entries):
    """--files：把「文件或目录」解析成 (only_set, match)。

    match(规范化绝对路径) -> bool；only_set 是这些路径所属的源名集合，供 kept/carry 判断
    范围。只接受已配置源之内的路径；catalog 档源整源一张卡、没有逐文件条目，直接拒绝。
    """
    targets, only = [], set()
    for entry in entries:
        ap = os.path.abspath(entry)
        if not os.path.exists(ap):
            raise RuntimeError("路径不存在：%s" % entry)
        src = _src_of_path(cfg, ap)
        if src is None:
            raise RuntimeError("不在任何已配置源内：%s" % entry)
        sname = src.get("name") or _src_label(src)
        if _src_mode(src) == "catalog":
            raise RuntimeError("源 %s 当前是目录卡档，--files 不适用；请整源重建（--only %s）"
                               % (_src_label(src), sname))
        targets.append(_norm_abs(ap))
        only.add(sname)

    def match(ap_norm):
        for t in targets:
            if ap_norm == t or ap_norm.startswith(t + os.sep):
                return True
        return False

    return only, match


def build_index(cfg, force=False, verbose=True, only=None, files=None, reembed=False):
    """重建/增量更新索引。

    only: 只重算这些源（项目标签或源名）的块，其余源的 meta 与向量原样保留。
    用于"只索引某一个项目"，避免为了一个项目重算全部源。
    files: 只重算这些文件/目录命中的块（可重复）。未点名的文件沿用旧块与旧 manifest
    条目，因此可以单文件重建；与 only / force 互斥。
    reembed: 彻底重编码（M1）：隐含 force，且连内容哈希缓存（embcache）与断点续算
    journal 都不用，每个块都真的过一遍模型。与 only / files 互斥。
    """
    t0 = time.time()
    # SVC-②：整个 build_index 期间处于「索引模式」——ensure_service 不认领任何宿主
    # watch pid，拉起的服务带 --no-watch；配合下面的租约心跳，宿主退出不会中断索引。
    _INDEX_MODE["on"] = True
    _INDEX_MODE["pid"] = os.getpid()
    p = paths(cfg)
    dim = int(cfg["embed"]["dim"])
    # S3-a0 P2：--force 从空 manifest 起，再叠加 --only 等于把其它源的条目全清掉
    #（历史上真踩过：逐源 --force --only 跑完 manifest 变 {}）。直接拒绝，二选一。
    if force and only:
        raise RuntimeError(
            "拒绝：--force 与 --only 不能同时使用（要么全量 --force 重建，要么去掉 --only 只更新指定源，"
            "否则会清掉其它源的条目）")
    if files and only:
        raise RuntimeError("拒绝：--files 与 --only 不能同时使用（--files 已隐含源范围）")
    if force and files:
        raise RuntimeError("拒绝：--force 与 --files 不能同时使用（全量重建请去掉 --files）")
    # M1：--reembed = 彻底重编码（忽略 embcache 与 journal）。它本身就代表「全部源、全部块」，
    # 跟只重算一部分源的 --only / 一部分文件的 --files 摆在一起没有语义，直接拒绝。
    if reembed and only:
        raise RuntimeError(
            "拒绝：--reembed 与 --only 不能同时使用（--reembed 是彻底重编码全部源；"
            "只更新指定源请去掉 --reembed）")
    if reembed and files:
        raise RuntimeError(
            "拒绝：--reembed 与 --files 不能同时使用（--reembed 是彻底重编码全部源；"
            "只重建指定文件请去掉 --reembed）")
    if reembed:
        force = True
    only_set, _match = None, None
    if files:
        only_set, _match = _files_scope(cfg, files)   # only_set 只由 files 推导
        if verbose:
            print("[vec] 只重建点名路径命中的文件：%s" % ", ".join(sorted(files)))
    if only:
        want = set(only)
        known = {}
        for src in all_sources(cfg):
            known[_src_label(src)] = src
            known[src.get("name", "")] = src
        picked = set()
        for name in want:
            src = known.get(name)
            if src is not None:
                picked.add(src.get("name") or _src_label(src))
        if not picked:
            raise RuntimeError("没有匹配的源：%s（可选：%s）" % (
                ", ".join(sorted(want)), ", ".join(sorted(set(_src_label(s) for s in all_sources(cfg))))))
        only_set = picked
        if verbose:
            print("[vec] 只更新源：%s" % ", ".join(sorted(only_set)))
    old_meta = [] if force else _load_meta(p)
    # 旧索引没有 emb 字段（切块/向量输入口径不同）→ 自动全量重建，避免新旧混用
    if old_meta and "emb" not in old_meta[0]:
        force = True
        old_meta = []
    old_vec = np.zeros((0, int(cfg["embed"]["dim"])), dtype=np.float32) if force or not os.path.exists(p["vectors"]) else np.load(p["vectors"])
    old_manifest = {} if force else _load_json(p["manifest"], {})   # 全量旧条目：只用于复用查找
    carry_manifest = {}                  # --only 时要原样带进新 manifest 的条目（非本轮源）
    kept_rows, kept_vecs = [], []

    def _in_scope(meta_row):
        """这条旧条目本轮是否要重算：--files 模式下看路径是否被点名；否则看源是否在 --only 里。"""
        if _match is not None:
            return _match(_norm_abs(meta_row.get("path") or ""))
        return bool(only_set and meta_row.get("src") in only_set)

    if only_set:
        n = min(len(old_meta), len(old_vec))
        for i in range(n):
            m = old_meta[i]
            if not _in_scope(m):
                kept_rows.append(dict(m))
                kept_vecs.append(old_vec[i])
        # 本轮不收的源（以及解析不出源的旧条目）→ 原样带进新 manifest。
        # 注意 old_manifest 本身保持「全量」不动：它是复用查找（prev）的唯一依据，
        # 过滤掉就会让本轮源的每个文件都判成「新文件」，files_changed 虚报全量。
        for k, v in old_manifest.items():
            src = _src_of_path(cfg, k)
            row = {"src": (src.get("name") or _src_label(src)) if src is not None else None,
                   "path": k}
            if src is None or not _in_scope(row):
                carry_manifest[k] = v

    # 内容哈希 -> 向量（跨文件复用，改名/移动不重算）
    # M1 全量重建提速：embcache 是「内容哈希 → 向量」的纯缓存，与 meta/manifest 的旧条目无关，
    # 所以 --force 也读它（只有 --reembed 例外）。force 的语义不变：old_meta / old_manifest
    # 仍是空，文件照样全部重切、manifest 从零重建，只有「同一段文本的向量」不必再问模型。
    # 实测：11,303 块的全量重建从约 1.3–2.7 小时降到十几秒。
    emb = {}
    emb_loaded = 0
    if not reembed and os.path.exists(p["embcache"]):
        try:
            # np.load 返回的是惰性 NpzFile，必须显式关闭：否则本进程一直持有这个文件句柄，
            # 后面 os.replace 覆盖它就会在 Windows 上 PermissionError（现场实测）。
            with np.load(p["embcache"], allow_pickle=False) as z:
                for h, v in zip(z["hashes"].tolist(), z["vecs"]):
                    emb[str(h)] = v
            emb_loaded = len(emb)
            if verbose and force and emb_loaded:
                print("[vec] 全量重建复用向量缓存：embcache 已载入 %d 条（同样内容不再过模型）"
                      % emb_loaded)
        except Exception as e:
            # 缓存坏了就当作没有：只警告，不崩；本次逐块重算，结束时按全量覆盖写回。
            emb = {}
            emb_loaded = 0
            _service_warn(cfg, "embcache 读取失败（%s: %s），本次忽略缓存、全部重算"
                          % (type(e).__name__, e))
            if verbose:
                print("[vec] WARNING embcache 损坏/不可读（%s），已忽略，本次全部重算" % type(e).__name__)
    elif reembed and verbose:
        print("[vec] --reembed：忽略 embcache 与 journal，全部块重新过模型")

    # 旧的 hash -> (meta, 向量)
    old_by_hash = {}
    for i, m in enumerate(old_meta):
        if i < len(old_vec):
            old_by_hash[m["hash"]] = (m, old_vec[i])
            emb.setdefault(m["hash"], old_vec[i])
    for i, m in enumerate(kept_rows):
        emb.setdefault(m["hash"], kept_vecs[i])

    # ---- 断点续算（S1-1）：回灌上一次被杀留下的向量日志 ----
    # jmap 里命中的 hash 不用再过模型；jhit 先把位置记下来，等文件遍历完一次性从磁盘取回。
    # M1：--reembed 是「彻底重编码」，连这份日志也不回灌（本轮新算的照常追加，收尾逻辑不变）。
    jr = None if reembed else _journal_open(p, dim, cfg, verbose=verbose)
    jmap = jr.offsets if jr is not None else {}
    jhit = []                        # [(rows 下标, sha1[:20])]
    j_reused = 0

    # P1：--only 逐源跑时 manifest 必须「带上本轮没处理的源」的旧条目（carry_manifest），
    # 否则每跑一个源就把整份 manifest 覆盖成只剩本轮的源；本例最后一个跑的是 catalog 源
    # （不写 manifest）→ 直接变成 {}，下次增量把每个文件都当新文件重切。
    # 全量跑（无 only_set）保持旧语义：从空字典开始；force 时同样清空（carry_manifest 为空）。
    manifest = dict(carry_manifest) if (only_set and not force) else {}
    rows, toks = list(kept_rows), [_norm(m.get("emb") or m["text"]) for m in kept_rows]
    need, need_pos = [], []          # 需要新算向量的文本
    stats = {"files": 0, "files_changed": 0, "chunks": 0, "reused": 0, "new": 0, "by_src": {}}
    if only_set:
        stats["only"] = sorted(only_set)

    label_of = dict((src.get("name") or _src_label(src), _src_label(src))
                    for src in all_sources(cfg))

    # ---- 源级约束（S2-5）：max_chunks 上限 + catalog 冷源目录卡 ----
    # 两个键都没出现在任何源配置里时，下面这些状态全空、分支全不触发，走原路径。
    src_caps = {}                    # 源名 -> max_chunks（只在配置了上限的源里出现）
    for s in all_sources(cfg):
        cap = _src_max_chunks(s)
        if cap:
            src_caps[s.get("name") or _src_label(s)] = cap
    cat_sources = []                 # catalog 模式、且（--only 时）被点名的冷源
    dig_sources = []                 # digest 模式、且（--only 时）被点名的源
    for s in all_sources(cfg):
        if _src_digest_marker(s) and _src_catalog_marker(s):
            # 两种模式互斥：catalog 更省（一个源一张卡），配置冲突时按 catalog 走并留个痕
            print("[vec] 源 %s 同时配置了 catalog 与 digest，按 catalog 处理（catalog 优先）"
                  % _src_label(s))
        mode = _src_mode(s)
        sname = s.get("name") or _src_label(s)
        if only_set and sname not in only_set:
            continue                 # --only 没点名的源：保留旧块（kept_rows 里）
        if mode == "catalog":
            cat_sources.append(s)
        elif mode == "digest":
            dig_sources.append(s)
    src_used = {}                    # 源名 -> 已入索引块数（只统计配了上限的源）
    src_bytes, src_chunk_obs = {}, {}  # 源名 -> 已切文件的字节/块数（估被跳过文件的块数用）
    trunc_files, trunc_chunks = {}, {}
    trunc_est = set()                # 被跳过文件的块数是按大小估的（标进 stats 免得当精确值）
    catalog_info = {}
    digest_info = {}

    def rel(p_, owner=None):
        """相对路径。owner 传入时用它（与 iter_source_files 同口径），
        否则退回最长前缀——两者口径必须一致，否则子源标签会覆盖父源文件。"""
        ap = os.path.abspath(p_)
        src = None
        if owner and owner in label_of:
            for cand in all_sources(cfg):
                if (cand.get("name") or _src_label(cand)) == owner:
                    src = cand
                    break
        if src is None:
            best = None
            for cand in all_sources(cfg):
                r = os.path.abspath(cand["root"])
                if (ap == r or ap.startswith(r + os.sep)) and (best is None or len(r) > len(best[0])):
                    best = (r, cand)
            if best:
                src = best[1]
        if src is not None:
            r = os.path.abspath(src["root"])
            return _src_label(src) + "/" + os.path.relpath(ap, r).replace(os.sep, "/")
        return os.path.basename(p_)

    files = sorted(iter_source_files(cfg, only=only_set))
    if _match is not None:
        files = [(name, path) for name, path in files if _match(_norm_abs(path))]
    for src_name, path in files:
        cap = src_caps.get(src_name, 0)
        if cap and src_used.get(src_name, 0) >= cap:
            # 已达源级上限：这个源的后续文件不再切，只记截断（S2-5）。
            # 块数优先用旧 manifest 里的真实值；没有就按「本源已切文件的字节/块比例」估，
            # 再不行才按大小粗估——总之不让它静默变 0。
            _prev = old_manifest.get(os.path.abspath(path)) or {}
            _known = len(_prev.get("hashes") or [])
            _obs_b = src_bytes.get(src_name, 0)
            _obs_c = src_chunk_obs.get(src_name, 0)
            if _known:
                trunc_chunks[src_name] = trunc_chunks.get(src_name, 0) + _known
            elif _obs_b > 0:
                try:
                    _sz = os.path.getsize(path)
                except OSError:
                    _sz = 0
                trunc_chunks[src_name] = trunc_chunks.get(src_name, 0) + max(
                    1, int(round(_sz * float(_obs_c) / float(_obs_b))))
                trunc_est.add(src_name)
            else:
                trunc_chunks[src_name] = trunc_chunks.get(src_name, 0) + _chunk_estimate(path, cfg)
                trunc_est.add(src_name)
            trunc_files[src_name] = trunc_files.get(src_name, 0) + 1
            continue
        st = os.stat(path)
        key = os.path.abspath(path)
        prev = old_manifest.get(key)
        rel_now = rel(path, src_name)
        stats["files"] += 1
        by = stats["by_src"].setdefault(src_name, {"files": 0, "chunks": 0})
        by["files"] += 1
        # 归属或相对路径变了也要重切：否则 meta 里的 rel/引用前缀会留在旧源名下
        same_owner = (prev or {}).get("src") == src_name and (prev or {}).get("rel") == rel_now
        # S3-a0 P1：manifest 带 mode 指纹，档位变了（full↔digest↔catalog）就重切，
        # 否则降档不省空间、升档不生效（老条目缺 mode 视为不匹配 → 本轮重切一次）。
        if prev and same_owner and not force and prev.get("mode") == "full" and prev.get("mtime_ns") == st.st_mtime_ns and prev.get("size") == st.st_size:
            hs = prev["hashes"]
            if all(h in old_by_hash for h in hs):
                take = hs
                if cap and len(hs) > cap - src_used.get(src_name, 0):
                    # 整文件复用会冲过上限：只取装得下的前几块，其余计入截断
                    take = hs[:max(0, cap - src_used.get(src_name, 0))]
                    trunc_files[src_name] = trunc_files.get(src_name, 0) + 1
                    trunc_chunks[src_name] = trunc_chunks.get(src_name, 0) + (len(hs) - len(take))
                for h in take:
                    m = dict(old_by_hash[h][0])
                    rows.append(m)
                    toks.append(_norm(m.get("emb") or m["text"]))
                if len(take) == len(hs):
                    manifest[key] = prev
                stats["reused"] += len(take)
                src_used[src_name] = src_used.get(src_name, 0) + len(take)
                src_bytes[src_name] = src_bytes.get(src_name, 0) + st.st_size
                src_chunk_obs[src_name] = src_chunk_obs.get(src_name, 0) + len(hs)
                # 复用的文件也要记块数，否则增量索引后 stats.by_src.chunks 会全变 0
                by["chunks"] += len(take)
                continue
        stats["files_changed"] += 1
        try:
            chs = chunk_file(path, cfg, rel_now)
        except Exception as e:
            if verbose:
                print("[vec] 跳过 %s：%s" % (path, e))
            continue
        # 兜底硬上限：split_long 关着时也要防止单块过大（审计 PY-05）。
        for c in chs:
            c["text"] = _clamp_hard(c.get("text") or "", cfg)
        # 源级 max_chunks（S2-5）：这个文件也装不下就截断，超出的块计数后丢掉
        dropped = 0
        if cap:
            room = cap - src_used.get(src_name, 0)
            if len(chs) > room:
                dropped = len(chs) - max(0, room)
                chs = chs[:max(0, room)]
                trunc_files[src_name] = trunc_files.get(src_name, 0) + 1
                trunc_chunks[src_name] = trunc_chunks.get(src_name, 0) + dropped
        src_used[src_name] = src_used.get(src_name, 0) + len(chs)
        src_bytes[src_name] = src_bytes.get(src_name, 0) + st.st_size
        src_chunk_obs[src_name] = src_chunk_obs.get(src_name, 0) + len(chs) + dropped
        hs = []
        rel_path = rel_now
        by["chunks"] += len(chs)
        for c in chs:
            # 向量化时带上「文件 · 标题」上下文（轻量版 contextual retrieval），
            # 正文仍单独存，用于展示与引用。
            body = c["text"]
            # 代码块的正文本身已以 rel 开头，别再把路径前置一遍（会把语义稀释成路径匹配）
            if body.startswith(rel_path):
                emb_text = (c["heading"] + " | " + body) if c["heading"] else body
            else:
                emb_text = (rel_path + " | " + c["heading"] + " | " + body) if c["heading"] else (rel_path + " | " + body)
            h = sha1(emb_text)
            hs.append(h)
            meta = {"hash": h, "src": src_name, "path": key, "rel": rel_path,
                    "line": c["line"], "heading": c["heading"], "text": c["text"], "emb": emb_text}
            if c.get("ptext"):
                meta["ptext"] = c["ptext"]
            rows.append(meta)
            toks.append(_norm(emb_text))
            if h in emb:
                stats["reused"] += 1
            elif h in jmap:
                # 上次被杀前已经算好并落进 journal 的向量 → 不再过模型
                stats["reused"] += 1
                jhit.append((len(rows) - 1, h))
            else:
                need.append(emb_text)
                need_pos.append(len(rows) - 1)
                stats["new"] += 1
        # 被截断的文件不写 manifest：下次跑会重新切、重新截，结果依旧确定。
        #（写了就等于宣称「这个文件已完整索引」，那才是隐患）
        if not dropped:
            manifest[key] = {"mtime_ns": st.st_mtime_ns, "size": st.st_size,
                             "hashes": hs, "src": src_name, "rel": rel_now, "mode": "full"}

    # ---- catalog 冷源（S2-5）：正文不切块，只把一张目录卡切成 1..5 块送进索引 ----
    for src in cat_sources:
        src_name = src.get("name") or _src_label(src)
        try:
            cards = build_catalog_chunks(cfg, src, verbose=verbose)
        except Exception as e:
            if verbose:
                print("[vec] 冷源 %s 目录卡生成失败：%s" % (_src_label(src), e))
            continue
        rel_card = _src_label(src) + "/" + _CARD_REL
        cpath = os.path.abspath(src["root"])
        for c in cards:
            body = _clamp_hard(c.get("text") or "", cfg)
            emb_text = (rel_card + " | " + c["heading"] + " | " + body) if c["heading"] else (rel_card + " | " + body)
            h = sha1(emb_text)
            rows.append({"hash": h, "src": src_name, "path": cpath, "rel": rel_card,
                         "line": c["line"], "heading": c["heading"], "text": body, "emb": emb_text,
                         "kind": "catalog", "catalog": True, "source_mode": "catalog",
                         "card_files": c["card_files"], "card_indexable": c["card_indexable"],
                         "card_last_activity": c["card_last_activity"]})
            toks.append(_norm(emb_text))
            if h in emb:
                stats["reused"] += 1
            elif h in jmap:
                # 上次被杀前已算好并落进 journal 的向量 → 复用（目录卡与正文块走同一条 hash 通路）
                stats["reused"] += 1
                jhit.append((len(rows) - 1, h))
            else:
                need.append(emb_text)
                need_pos.append(len(rows) - 1)
                stats["new"] += 1
        catalog_info[src_name] = {"label": _src_label(src),
                                  "files": (cards[0]["card_files"] if cards else 0),
                                  "chunks": len(cards),
                                  "last_activity": (cards[0]["card_last_activity"] if cards else "")}

    # ---- digest 热源（S2-6）：正文不切块，每个可索引文件只出一张「文件卡」 ----
    # 与正文块走同一条 hash / embcache / journal / manifest 通路：复跑只重算改动文件，
    # 被杀后靠 journal 续算，max_chunks 之外的统计口径也一致（files/chunks 从 rows 反算）。
    if dig_sources:
        _roots = [os.path.abspath(x["root"]) for x in all_sources(cfg)]
        _names = {os.path.abspath(x["root"]): x["name"] for x in all_sources(cfg)}
        _accept = dict((os.path.abspath(x["root"]),
                        tuple(e.lower() for e in (x.get("extensions") or [".md"])))
                       for x in all_sources(cfg))
    for src in dig_sources:
        src_name = src.get("name") or _src_label(src)
        _dg = src.get("digest")
        dopt = _dg if isinstance(_dg, dict) else {}
        include_lead = bool(dopt.get("include_lead"))
        # digest.max_outline_lines（默认 12）/ digest.outline_fallback（默认 true）
        try:
            max_outline = int(dopt.get("max_outline_lines") or _DIGEST_MAX_OUTLINE)
        except (TypeError, ValueError):
            max_outline = _DIGEST_MAX_OUTLINE
        if max_outline <= 0:
            max_outline = _DIGEST_MAX_OUTLINE
        outline_fallback = dopt.get("outline_fallback", True) is not False
        outline_kinds = {}
        flist = _collect_src_files(cfg, src, _roots, _names, _accept, set())
        if _match is not None:
            flist = [x for x in flist if _match(_norm_abs(x[2]))]
        d_files = d_chunks = 0
        for rel_file, key, path in flist:
            try:
                st = os.stat(path)
            except OSError:
                continue
            rel_now = _src_label(src) + "/" + rel_file
            stats["files"] += 1
            d_files += 1
            prev = old_manifest.get(key)
            same_owner = (prev or {}).get("src") == src_name and (prev or {}).get("rel") == rel_now
            if prev and same_owner and not force and prev.get("mode") == "digest" and prev.get("mtime_ns") == st.st_mtime_ns and prev.get("size") == st.st_size:
                hs = prev.get("hashes") or []
                if hs and all(h in old_by_hash for h in hs):
                    for h in hs:
                        m = dict(old_by_hash[h][0])
                        rows.append(m)
                        toks.append(_norm(m.get("emb") or m["text"]))
                        _k = m.get("outline_kind") or "none"
                        outline_kinds[_k] = outline_kinds.get(_k, 0) + 1
                    manifest[key] = prev
                    stats["reused"] += len(hs)
                    d_chunks += len(hs)
                    continue
            stats["files_changed"] += 1
            try:
                body, _t, okind = build_digest_card(cfg, path, rel_now, st,
                                                    include_lead=include_lead,
                                                    max_outline=max_outline,
                                                    outline_fallback=outline_fallback)
            except Exception as e:
                if verbose:
                    print("[vec] 文件卡生成失败 %s：%s" % (path, e))
                continue
            body = _clamp_hard(body, cfg)
            emb_text = rel_now + " | " + body
            h = sha1(emb_text)
            rows.append({"hash": h, "src": src_name, "path": key, "rel": rel_now, "line": 1,
                         "heading": _DIGEST_REL_TAG, "text": body, "emb": emb_text,
                         "digest": True, "source_mode": "digest", "kind": "file_card",
                         "outline_kind": okind})
            outline_kinds[okind] = outline_kinds.get(okind, 0) + 1
            toks.append(_norm(emb_text))
            manifest[key] = {"mtime_ns": st.st_mtime_ns, "size": st.st_size,
                             "hashes": [h], "src": src_name, "rel": rel_now, "mode": "digest"}
            d_chunks += 1
            if h in emb:
                stats["reused"] += 1
            elif h in jmap:
                # 上次被杀前已算好并落进 journal 的向量 → 复用（与正文块同一条通路）
                stats["reused"] += 1
                jhit.append((len(rows) - 1, h))
            else:
                need.append(emb_text)
                need_pos.append(len(rows) - 1)
                stats["new"] += 1
        digest_info[src_name] = {"label": _src_label(src), "files": d_files, "chunks": d_chunks,
                                 "outline_kinds": outline_kinds}
        if verbose:
            print("[vec] digest 源 %s：%d 个文件 → %d 张文件卡（不存正文片段）"
                  % (_src_label(src), d_files, d_chunks))
            if outline_kinds:
                print("[vec] 大纲识别：%s" % ", ".join(
                    "%s=%d" % (k, outline_kinds[k]) for k in sorted(outline_kinds)))

    if jhit:
        got = jr.fetch([h for _pos, h in jhit]) if jr is not None else {}
        for pos, h in jhit:
            v = got.get(h)
            if v is None:            # journal 那条坏了/被截断 → 老老实实现算
                need.append(rows[pos].get("emb") or rows[pos]["text"])
                need_pos.append(pos)
                stats["reused"] -= 1
                stats["new"] += 1
            else:
                emb[h] = v
                j_reused += 1
        if verbose and j_reused:
            print("[vec] 断点续算命中：%d 块直接复用 journal 里的向量" % j_reused)

    # M1-progress：这一行的前缀格式固定（插件 supervisor.js 按 ^\[vec\] 需要新算向量：(\d+) 块 解析），
    # 全命中（N=0）也要打印——job 日志第一眼就能看出「这次零重算」。
    if verbose:
        print("[vec] 需要新算向量：%d 块（复用 %d 块%s）"
              % (len(need), stats["reused"],
                 ("，其中 embcache 命中 %d" % emb_loaded) if emb_loaded else ""))
    if need:
        ensure_service(cfg, verbose=verbose)
        # SVC-②：索引期间拿一条服务租约——宿主（DSH/终端）退出时服务不会立刻自杀，
        # 否则索引跑到一半会收到 ConnectionResetError。结束/异常都释放。
        lease = _ServiceLease(cfg).start()
        try:
            vecs = embed_texts(cfg, need, kind="document", verbose=verbose,
                               sink=(jr.append if jr is not None else None),
                               reused=stats["reused"], t_start=t0, bulk=True)
        finally:
            lease.release()
            _restore_watch_after_index(cfg)
            # M1-watchpid：把服务切回跟随模式之后、索引「收尾」（写 meta/manifest/向量矩阵、
            # 统计、日志）还没完的这几十秒里，宿主一退服务照样会被带走，实测 41 分钟的慢跑
            # 就死在尾部这段时间。所以收尾期间再拿一份自己用的租约（纯延时释放，不碰绑定），
            # 写完即释放。
            tail_lease = _ServiceLease(cfg).start()
        for pos, v in zip(need_pos, vecs):
            emb[rows[pos]["hash"]] = v

    if not rows:
        raise RuntimeError("没有可索引内容，检查 config.json 的 sources")

    dim = int(cfg["embed"]["dim"])
    mat = np.zeros((len(rows), dim), dtype=np.float32)
    for i, m in enumerate(rows):
        v = emb.get(m["hash"])
        if v is None:
            raise RuntimeError("内部错误：%s 缺向量" % m["hash"])
        mat[i] = v
    n = np.linalg.norm(mat, axis=1, keepdims=True)
    mat = mat / np.maximum(n, 1e-9)

    cur = [m["hash"] for m in rows]
    stack = np.stack([emb[h] for h in cur]).astype(np.float32)

    def _write_npz(f):
        np.savez(f, hashes=np.array(cur), vecs=stack)

    # 五连写集中原子替换：要么全是旧索引，要么全是新索引，不会留下半截（审计 PY-01）。
    atomic_write_group([
        (p["meta"], text_writer("".join(json.dumps(m, ensure_ascii=False) + "\n" for m in rows))),
        (p["tokens"], text_writer(json.dumps({"ch": toks}, ensure_ascii=False))),
        (p["manifest"], text_writer(json.dumps(manifest, ensure_ascii=False))),
        (p["embcache"], _write_npz),
        (p["vectors"], lambda f: np.save(f, mat)),
    ])

    # journal 收尾：五连写成功之后才动它 —— 已落进 embcache 的条目摘掉，没吸收的留着下次续算。
    # 失败路径（上一句抛异常）不调用 = 不截断，宁多留不丢。
    if jr is not None:
        jr.finish(cur)

    by_src = {}
    seen = set()
    for m in rows:
        b = by_src.setdefault(m["src"], {"files": 0, "chunks": 0})
        b["chunks"] += 1
        key = (m["src"], m["rel"])
        if key not in seen:
            seen.add(key)
            b["files"] += 1
    # ---- 跨源继承（task-18）：逐源 --only 跑索引时，本轮没碰到的源经过下面的重建只剩
    #      files/chunks，catalog_* / max_chunks / truncated_* 会被抹掉 —— JS 侧据此把已建成的
    #      目录卡重新当「未建成」（每源估 5 块 → pendingIndex 永远卡住），auto_max_chunks 调小
    #      后更会永久挡住目录卡刷新。所以这里把旧 stats.json 里的这些附加字段接过来：
    #      本轮真正写过的键一律以新值为准（只有「旧有新无」的键才继承）。
    #      两个模式键都没配置时旧 stats 里也没有这些字段、上面两个 dict 也是空
    #      → 输出与旧版逐字段一致（journal=false 对照用例靠这一条）。
    #      force = 整个索引从零重建，旧结论作废，不继承。
    _old_stats = _load_json(os.path.join(p["dir"], "stats.json"), {})
    if not isinstance(_old_stats, dict):
        _old_stats = {}
    _old_by = _old_stats.get("by_src")
    _old_by = _old_by if isinstance(_old_by, dict) else {}
    _old_cat = _old_stats.get("catalog_sources")
    _old_cat = _old_cat if isinstance(_old_cat, list) else []
    _old_trunc = _old_stats.get("truncated_sources")
    _old_trunc = _old_trunc if isinstance(_old_trunc, dict) else {}
    _old_dig = _old_stats.get("digest_sources")
    _old_dig = _old_dig if isinstance(_old_dig, list) else []
    if force:
        _old_by, _old_cat, _old_trunc, _old_dig = {}, [], {}, []
    # 「本轮处理过」的源 = 文件清单里出现过的源 + 目录卡/文件卡真的重建成功的源。
    # 卡源这轮生成失败（info 里没它）不算处理过 → 旧卡字段照样继承，不掉卡。
    processed = set(name for name, _path in files)
    processed.update(catalog_info)
    processed.update(digest_info)
    # 只继承仍然配置着的源（源已从 config 删掉时别把幽灵条目搬回来）。
    _known = set(label_of)
    _EXTRA_KEYS = ("mode", "catalog_files", "catalog_chunks", "catalog_last_activity",
                   "digest_files", "digest_chunks", "outline_kinds",
                   "max_chunks", "truncated_files", "truncated_chunks")
    for src_name, ob in _old_by.items():
        if src_name in processed or src_name not in _known or not isinstance(ob, dict):
            continue
        b = by_src.setdefault(src_name, {"files": 0, "chunks": 0})
        for k in _EXTRA_KEYS:
            if k in ob and k not in b:
                b[k] = ob[k]
    # 旧 stats 若只留了 truncated_sources 汇总（by_src 里缺那几个键），按汇总补齐
    for src_name, entry in _old_trunc.items():
        if src_name in processed or src_name not in _known or not isinstance(entry, dict):
            continue
        b = by_src.setdefault(src_name, {"files": 0, "chunks": 0})
        for k in ("max_chunks", "truncated_files", "truncated_chunks"):
            if k in entry and k not in b:
                b[k] = entry[k]
    # ---- 源级模式的结果（S2-5）：字段只「新增」，且只在真的用到 catalog/max_chunks 时才加。
    #      两个键都没配置时不加任何字段——journal=false 的新旧代码 stats 对照才不会出现差异。
    #      catalog_sources / truncated_sources 取「旧 + 本轮」的并集（本轮有值就覆盖旧值），
    #      否则逐源跑一次就把别的源的目录卡标记抹平了（task-18）。
    if catalog_info or _old_cat:
        _still_catalog = set(s.get("name") or _src_label(s)
                             for s in all_sources(cfg) if _src_mode(s) == "catalog")
        _cat_union = set(catalog_info) | (set(x for x in _old_cat if isinstance(x, str)) & _still_catalog)
        if _cat_union:
            stats["catalog_sources"] = sorted(_cat_union)
        for src_name, ci in catalog_info.items():
            b = by_src.setdefault(src_name, {"files": 0, "chunks": 0})
            b["mode"] = "catalog"
            b["catalog_files"] = ci["files"]
            b["catalog_chunks"] = ci["chunks"]
            b["catalog_last_activity"] = ci["last_activity"]
    # ---- digest 热源的结果（S2-6）：字段同样只「新增」，且只在真的配置了 digest 源时才加；
    #      digest_sources 也取「旧 + 本轮」并集，逐源 --only 不会把别的源的文件卡标记抹平。
    if digest_info or _old_dig:
        _still_digest = set(s.get("name") or _src_label(s)
                            for s in all_sources(cfg) if _src_mode(s) == "digest")
        _dig_union = set(digest_info) | (set(x for x in _old_dig if isinstance(x, str)) & _still_digest)
        if _dig_union:
            stats["digest_sources"] = sorted(_dig_union)
        for src_name, di in digest_info.items():
            b = by_src.setdefault(src_name, {"files": 0, "chunks": 0})
            b["mode"] = "digest"
            b["digest_files"] = di["files"]
            b["digest_chunks"] = di["chunks"]
            if di.get("outline_kinds"):
                b["outline_kinds"] = di["outline_kinds"]
        # 大纲识别质量的全局口径 = 各源 per-src 计数相加（逐源 --only 跑也不会被抹平）
        _all_kinds = {}
        for _sn in stats.get("digest_sources") or []:
            for _k, _v in ((by_src.get(_sn) or {}).get("outline_kinds") or {}).items():
                _all_kinds[_k] = _all_kinds.get(_k, 0) + int(_v or 0)
        if _all_kinds:
            stats["digest_outline"] = _all_kinds
    # 截断汇总同样取并集：本轮没碰到的源的截断结论（含 max_chunks）继承过来，
    # 本轮处理到的源用新值覆盖；两边都空时不写这个键（保持旧版 stats 字段集）。
    _trunc_union = dict((k, v) for k, v in _old_trunc.items()
                        if k not in processed and k in _known and isinstance(v, dict))
    if trunc_files or _trunc_union:
        stats["truncated_sources"] = _trunc_union
        for src_name in sorted(trunc_files):
            b = by_src.setdefault(src_name, {"files": 0, "chunks": 0})
            b["max_chunks"] = src_caps.get(src_name, 0)
            b["truncated_files"] = trunc_files[src_name]
            b["truncated_chunks"] = trunc_chunks.get(src_name, 0)
            est = src_name in trunc_est
            entry = {"max_chunks": b["max_chunks"],
                     "truncated_files": b["truncated_files"],
                     "truncated_chunks": b["truncated_chunks"]}
            if est:
                entry["truncated_chunks_estimated"] = True
            stats["truncated_sources"][src_name] = entry
            if verbose:
                print("[vec] 源 %s 达到 max_chunks=%d，跳过 %d 个文件 / %d 块%s"
                      % (src_name, b["max_chunks"], b["truncated_files"], b["truncated_chunks"],
                         "（块数按文件大小估）" if est else ""))
    stats["by_src"] = by_src
    stats["files"] = len(seen)
    stats.update({"chunks": len(rows), "dim": dim, "seconds": round(time.time() - t0, 1),
                  "built_at": time.strftime("%Y-%m-%d %H:%M:%S")})
    # M1：全量重建时 embcache 载入了多少条（= 多少块的向量直接来自缓存）、本次是不是 --reembed。
    # 两者都只在对应场景出现，增量路径的 stats 字段集不变。
    if force and emb_loaded:
        stats["embcache_loaded"] = emb_loaded
    if reembed:
        stats["reembed"] = True
    # 只有开了 journal 才写这几个字段：journal=false 时 stats.json 与旧版逐字段一致（便于对照）
    if jr is not None:
        stats["journal_reused"] = j_reused
        stats["journal_written"] = jr.written
        stats["journal_bytes_left"] = (os.path.getsize(p["journal"]) if os.path.exists(p["journal"]) else 0)
    atomic_write_text(os.path.join(p["dir"], "stats.json"), json.dumps(stats, ensure_ascii=False, indent=1))
    try:
        tail_lease.release()   # M1-watchpid：收尾写完再放掉尾部租约（异常路径下也随 finally 之外的进程退出而过期）
    except Exception:
        pass
    return stats


# ---------------------------------------------------------------- search
def _rrf(scores, k=60):
    order = np.argsort(-scores)
    r = np.empty(len(scores), dtype=np.float32)
    r[order] = np.arange(1, len(scores) + 1)
    return 1.0 / (k + r)


def snippet(text, n):
    t = re.sub(r"\s+", " ", text).strip()
    return t if len(t) <= n else t[:n] + "…"


def _hit_kind(m):
    """S3-a0 P3：命中块的类型（正文 / 文件卡 / 目录卡）。

    S3b 分栏渲染需要区分出来：以前 21 张目录卡和 150 张文件卡混在正文里，
    模型会把文件名清单当正文回答。未知标记一律当 body。
    """
    if m.get("catalog"):
        return "catalog_card"
    if m.get("digest"):
        return "file_card"
    k = m.get("kind")
    if k == "catalog":
        return "catalog_card"
    if k == "file_card":
        return "file_card"
    return "body"


def _rrf_det(scores, secondary_positions, rrf_k=60):
    """固定并列键的 RRF：先按 (-score, rel, line, 全局块号) 稳定排序，再分配 1..N 名次。

    secondary_positions 是「允许顺序里按二级键排好的位置」。旧实现用非稳定 argsort，
    并列项顺序不定；这里只固定同分时的先后，不改变 RRF 公式和零分也占位的语义。
    """
    n = len(scores)
    if n == 0:
        return np.zeros(0, dtype=np.float32)
    sec = secondary_positions
    order = np.argsort(-scores[sec], kind="stable")
    picked = sec[order]
    ranks = np.arange(1, n + 1, dtype=np.float32)
    out = np.empty(n, dtype=np.float32)
    out[picked] = 1.0 / (float(rrf_k) + ranks)
    return out


def _empty_search_info(state, build_ms):
    """无允许块时的完整 info 形状（数值字段全部保留，不让旧断言吃到缺键）。"""
    return {"ms": 0, "ms_retrieve": 0, "ms_rerank": 0, "ms_rerank_service": 0,
            "reranked": False, "ms_snapshot_build": int(build_ms), "snapshot_cache": state,
            "ms_sparse_score": 0, "ms_embed_query": 0, "ms_embed_queue_infer": None,
            "ms_dense_score": 0, "ms_fusion": 0}


def _normalize_src_filter(src, srcs):
    """严格校验 search 的 src / srcs 并归一为 token 列表。

    - src 只能是 str 或 None；srcs 只能是 None、str、list/tuple[str]；
    - 其他类型（int/dict/set/含非 str 元素的列表等）统一抛 ValueError，便于 HTTP 映射 400；
    - srcs 为 str 时按英文逗号拆分；空串/空列表归一为空 token。
      按 3.2.1 兼容口径：None、[]、''、src=''、src+空 srcs 等空 token 不构成过滤；
      纯空白不是空串（保留为未知 token → 零命中，与旧行为一致）。
    """
    if src is not None and not isinstance(src, str):
        raise ValueError("src 必须是 str 或 None，收到 %s" % type(src).__name__)
    tokens = []
    if src is not None and src != "":
        _s = src.strip()
        # 空串不构成过滤；纯空白不是合法源名，保留为未知 token（旧行为也是匹配不到→零命中）
        tokens.append(_s if _s else src)
    if srcs is None:
        pass
    elif isinstance(srcs, str):
        if srcs != "":
            for part in srcs.split(","):
                _p = part.strip()
                if _p:
                    tokens.append(_p)
                elif part:
                    tokens.append(part)
    elif isinstance(srcs, (list, tuple)):
        for _i, item in enumerate(srcs):
            if not isinstance(item, str):
                raise ValueError("srcs 列表第 %d 项必须是 str，收到 %s" % (_i, type(item).__name__))
            if item == "":
                continue
            _p = item.strip()
            tokens.append(_p if _p else item)
    else:
        raise ValueError("srcs 必须是 None、str 或 list/tuple[str]，收到 %s" % type(srcs).__name__)
    return tokens


def _source_alias_index(cfg):
    """配置源别名表：canonical name、id、显式 label → canonical metadata.src 值。

    canonical 与 build_index 写入 meta.src 的口径一致（source.name，缺 name 时回退 _src_label），
    与 _src_label 的展示 label 不同，避免把「显示名」误当存储值。
    """
    entries, seen = [], set()

    def _collect(seq, only_enabled=False):
        for s in (seq or []):
            if not isinstance(s, dict) or not s.get("root"):
                continue
            if only_enabled and s.get("enabled") is False:
                continue
            try:
                canon = str(s.get("name") or _src_label(s)).strip()
            except Exception:
                continue
            if not canon or canon in seen:
                continue
            seen.add(canon)
            entries.append((canon, s))

    if isinstance(cfg, dict):
        try:
            _collect(all_sources(cfg))
        except Exception:
            pass
        _collect(cfg.get("sources"))
        _collect(project_sources(cfg), only_enabled=True)

    names, ids, labels, info = {}, {}, {}, {}
    for canon, s in entries:
        raw_name = s.get("name") if isinstance(s.get("name"), str) and s.get("name") else None
        raw_id = s.get("id") if isinstance(s.get("id"), str) and s.get("id") else None
        raw_label = s.get("label") if isinstance(s.get("label"), str) and s.get("label") else None
        sid = raw_id.strip() if raw_id and raw_id.strip() else None
        label = raw_label.strip() if raw_label and raw_label.strip() else None
        # raw_* 保留未 strip 的配置原值：历史 index 的 meta.src 直接写 raw name/label，
        # 允许集合需同时含规范名与原始字面值，带首尾空格的旧源才能继续按 label/name 命中。
        info[canon] = {"id": sid, "label": label, "raw_name": raw_name, "raw_id": raw_id, "raw_label": raw_label}
        names.setdefault(canon, set()).add(canon)
        if sid:
            ids.setdefault(sid, set()).add(canon)
        if label:
            labels.setdefault(label, set()).add(canon)
    return names, ids, labels, info


def _resolve_source_allow(cfg, tokens, meta=None):
    """把过滤 token 解析为可匹配 metadata.src 的别名集合。

    返回 None = 不限制来源（token 为空）；返回 set() = 指定了过滤但无任何可匹配项（未知源→零命中）。
    解析优先级 name > id > 唯一 label；label/id 歧义抛 ValueError（明确中文信息）。
    别名集合覆盖 canonical name、id 与「唯一且不与任何源名/id 冲突的 label」，
    以兼容旧索引可能存了 name / 回退 label 的 meta.src 值（无需重建索引）。
    配置别名都解析不到的 token 再按 meta.src 字面值兜底（未同步配置的旧索引也仍可按原名过滤）。
    """
    if not tokens:
        return None
    try:
        names, ids, labels, info = _source_alias_index(cfg)
    except Exception:
        names, ids, labels, info = {}, {}, {}, {}
    allow = set()
    meta_srcs = None

    def _meta_values():
        nonlocal meta_srcs
        if meta_srcs is None:
            meta_srcs = set()
            for m in (meta or []):
                if isinstance(m, dict):
                    v = m.get("src")
                    if isinstance(v, str) and v:
                        meta_srcs.add(v)
        return meta_srcs

    for tok in tokens:
        targets = None
        if tok in names:
            targets = set(names[tok])
        elif tok in ids:
            targets = set(ids[tok])
            if len(targets) > 1:
                raise ValueError("源 id「%s」对应多个源（%s），请改用源名指定"
                                 % (tok, "、".join(sorted(targets))))
        elif tok in labels:
            targets = set(labels[tok])
            if len(targets) > 1:
                raise ValueError("源标签「%s」不唯一，对应多个源（%s）；请改用源名或 id 指定"
                                 % (tok, "、".join(sorted(targets))))
        if targets is not None:
            for canon in targets:
                allow.add(canon)
                inf = info.get(canon) or {}
                sid = inf.get("id")
                if sid and (sid not in names or names.get(sid) == {canon}):
                    allow.add(sid)
                lab = inf.get("label")
                # label 可加入的条件：该 label 唯一，且不与「别的源」的 name/id 冲突；
                # 与本 canon 自身同名/同 id 不算冲突（旧源没有 name 时 canon 就是去空格后的 label）。
                lab_conflict = ((lab in names and names.get(lab) != {canon})
                                or (lab in ids and ids.get(lab) != {canon}))
                lab_ok = bool(lab and len(labels.get(lab) or ()) == 1 and not lab_conflict)
                if lab_ok:
                    allow.add(lab)
                # 该源自己的原始字面值（含首尾空格）：raw_name 只随已解析到该源的 token 加入；
                # raw_id/raw_label 仍须通过与规范 id/label 相同的冲突检查，避免把别的源带入。
                raw_name = inf.get("raw_name")
                if isinstance(raw_name, str) and raw_name:
                    allow.add(raw_name)
                raw_id = inf.get("raw_id")
                if (isinstance(raw_id, str) and raw_id and sid
                        and (sid not in names or names.get(sid) == {canon})):
                    allow.add(raw_id)
                raw_label = inf.get("raw_label")
                if isinstance(raw_label, str) and raw_label and lab_ok:
                    allow.add(raw_label)
        elif tok in _meta_values():
            allow.add(tok)
    return allow


def search(cfg, query, k=None, use_rerank=None, src=None, srcs=None, verbose=False, idx=None,
           snapshot=None, in_service=False):
    """混合检索。

    snapshot=None：显式要求用传进来的 idx 现建一次快照（评测/探针等可复用 idx 的批处理）；
    snapshot=False：走旧 BM25（CLI 单次调用与服务回退使用，避免重复构建快照）；
    传 SparseSnapshot：使用常驻服务缓存的只读快照。
    in_service=True 时跳过 ensure_service 的自连 HTTP（服务自己就是 embedding 提供方）。
    """
    # 严格类型校验先于加载索引/调用 embedding：非法 src/srcs 立即 ValueError（HTTP 层可映射 400）。
    _filter_tokens = _normalize_src_filter(src, srcs)
    cfg_s = cfg["search"]
    k = int(k or cfg_s.get("k", 5))
    if use_rerank is None:
        use_rerank = bool(cfg_s.get("rerank", False))
    if idx is None:
        idx = load_index(cfg)
    meta, vec, ch = idx["meta"], idx["vectors"], idx["ch"]
    n_total = len(meta)
    allow = _resolve_source_allow(cfg, _filter_tokens, meta)

    # 快照可用性 / 本地构建。服务路径把构建放在缓存层并传 snapshot，这里只测本地构建。
    ms_snapshot_build = 0.0
    if snapshot is None:
        t_snap = time.perf_counter()
        try:
            manifest = _load_json(paths(cfg)["manifest"], {})
            snapshot = SparseSnapshot(idx, manifest)
            snapshot_state = "miss"
        except Exception:
            snapshot = None
            snapshot_state = "fallback"
        ms_snapshot_build = (time.perf_counter() - t_snap) * 1000.0
    elif snapshot is False:
        snapshot = None
        snapshot_state = "fallback"
    else:
        snapshot_state = "hit"

    # 指定了过滤却解析不到任何来源（未知源）→ 稳定零命中，info 形状与旧未知源一致。
    if allow is not None and not allow:
        return [], _empty_search_info(snapshot_state, ms_snapshot_build)

    mask = None
    if snapshot is not None:
        mask = snapshot.mask_for(allow) if allow is not None else None
        if mask is None:
            ok_idx = np.arange(snapshot.N, dtype=np.int64)
            secondary_positions = snapshot.secondary_order
            has_filter = False
        else:
            ok_idx = np.flatnonzero(mask).astype(np.int64)
            has_filter = True
            if ok_idx.size:
                pos = np.full(snapshot.N, -1, dtype=np.int64)
                pos[ok_idx] = np.arange(ok_idx.size, dtype=np.int64)
                secondary_positions = pos[snapshot.secondary_order[mask[snapshot.secondary_order]]]
            else:
                secondary_positions = np.zeros(0, dtype=np.int64)
    else:
        if allow is None:
            src_list = list(range(len(meta)))
        else:
            src_list = [i for i, m in enumerate(meta) if m.get("src") in allow]
        ok_idx = np.asarray(src_list, dtype=np.int64)
        has_filter = allow is not None
        if ok_idx.size:
            def _fb_key(pos):
                m = meta[int(ok_idx[pos])]
                try:
                    line = int(m.get("line") or 0)
                except (TypeError, ValueError):
                    line = 0
                return (str(m.get("rel") or ""), line, int(ok_idx[pos]))
            secondary_positions = np.asarray(sorted(range(len(ok_idx)), key=_fb_key), dtype=np.int64)
        else:
            secondary_positions = np.zeros(0, dtype=np.int64)

    if len(ok_idx) == 0:
        return [], _empty_search_info(snapshot_state, ms_snapshot_build)

    t0 = time.time()
    if not in_service:
        ensure_service(cfg, verbose=verbose)

    # 1) 稀疏：快照只遍历查询词倒排；回退路径沿用固定词项顺序的旧 BM25。
    t_sp = time.perf_counter()
    if snapshot is not None:
        full_scores = snapshot.scores_for(query, mask)
        bm = full_scores[ok_idx] if has_filter else full_scores
    else:
        subset = [ch[int(i)] for i in ok_idx]
        bm = BM25(subset).scores(query)
    ms_sparse = (time.perf_counter() - t_sp) * 1000.0

    # 2) 稠密：无过滤不再复制整张向量矩阵；有过滤只取允许行的子矩阵。
    embed_detail = {}
    t_emb = time.perf_counter()
    qv = embed_texts(cfg, [query], kind="query", verbose=False, detail=embed_detail)[0]
    ms_embed = (time.perf_counter() - t_emb) * 1000.0
    t_dense = time.perf_counter()
    if not has_filter:
        de = (vec @ qv).astype(np.float32)
    else:
        de = (vec[ok_idx] @ qv).astype(np.float32)
    ms_dense = (time.perf_counter() - t_dense) * 1000.0

    # 3) 固定词项顺序 + 显式并列键的 RRF 融合、标识符加成、候选截断与去重。
    t_fus = time.perf_counter()
    rrf_k = cfg_s.get("rrf_k", 60)
    fused = _rrf_det(bm, secondary_positions, rrf_k) + _rrf_det(de, secondary_positions, rrf_k)

    ident_boost = float(cfg_s.get("ident_boost", 1.5) or 0)
    if ident_boost > 0:
        idents = _query_idents(query)
        if idents:
            unit = 1.0 / (float(rrf_k) + 1.0)
            add = np.zeros(len(ok_idx), dtype=np.float32)
            pre_low = snapshot.lower_texts if snapshot is not None else None
            for n, gi in enumerate(ok_idx):
                if pre_low is not None:
                    blob = pre_low[int(gi)]
                else:
                    m = meta[int(gi)]
                    blob = ((m.get("heading") or "") + " " + m.get("text", "")).lower()
                hits_n = 0
                for tok in idents:
                    if tok in blob:
                        hits_n += 1
                if hits_n:
                    add[n] = ident_boost * unit * min(hits_n, 3)
            fused = fused + add

    # dedupe by (src, rel, line)：同一源内长块细切后同一位置只保留得分最高（并列时最靠前）的一块；
    # 源身份是键的一部分，不同源恰好同 rel/line 的块都保留。
    order = secondary_positions[np.argsort(-fused[secondary_positions], kind="stable")]
    seen_key = set()
    picked = []
    want = int(cfg_s.get("candidates", 30))
    for j in order:
        i = int(ok_idx[int(j)])
        m = meta[i]
        key = (m.get("src"), m.get("rel"), m.get("line"))
        if key in seen_key:
            continue
        seen_key.add(key)
        picked.append(int(j))
        if len(picked) >= want:
            break
    t_retrieve = time.time() - t0
    ms_fusion = (time.perf_counter() - t_fus) * 1000.0

    cands = []
    for r, j in enumerate(picked):
        i = int(ok_idx[j])
        m = meta[i]
        kind = _hit_kind(m)
        cands.append({"i": i, "rrf": float(fused[j]), "bm25": float(bm[j]), "cos": float(de[j]),
                      "src": m["src"], "rel": m["rel"], "line": m["line"],
                      "heading": m["heading"], "text": m.get("ptext") or m["text"],
                      "kind": kind,
                      # S3b C1：展开（读原文）/分栏渲染要用的三个字段。
                      # abs 就是 meta 行里的绝对路径（正文块/文件卡都是文件本身；目录卡是源 root）。
                      "abs": m.get("path") or "",
                      "source_mode": (m.get("source_mode")
                                      or ("catalog" if kind == "catalog_card"
                                          else "digest" if kind == "file_card" else "full")),
                      "card_files": int(m.get("card_files") or 0)})

    t_rerank, ms_rr = 0.0, 0
    if use_rerank:
        try:
            top = cands[: int(cfg_s.get("rerank_top", 8))]
            docs = [snippet(c["text"], 700) for c in top]
            scores, ms_rr = rerank(cfg, query, docs)
            for c, s in zip(top, scores):
                c["rerank"] = float(s)
            top.sort(key=lambda x: (-x["rerank"], x["rel"], x["line"], x["i"]))
            cands = top + cands[len(top):]
            t_rerank = (time.time() - t0) - t_retrieve
        except Exception as e:
            if verbose:
                print("[vec] 重排不可用，退回 RRF：%s" % e)

    # 每条命中带日期：优先正文日期，否则文件 mtime（按 (src, rel) 查快照/回退表，避免异源同名覆盖）。
    if snapshot is not None:
        mtimes = snapshot.mtimes
    else:
        mtimes = _manifest_mtimes(_load_json(paths(cfg)["manifest"], {}))

    def _date_of(src_name, rel, text):
        for mt in _DATE_RE.finditer(text or ""):
            year, month, day = int(mt.group(1)), int(mt.group(2)), int(mt.group(3))
            if 2000 <= year <= 2100 and 1 <= month <= 12 and 1 <= day <= 31:
                return "%04d-%02d-%02d" % (year, month, day)
        ns = mtimes.get((str(src_name), str(rel)))
        if ns:
            try:
                return time.strftime("%Y-%m-%d", time.localtime(ns / 1e9))
            except Exception:
                return ""
        return ""

    hits = []
    for r, c in enumerate(cands[:k]):
        hits.append({
            "rank": r + 1,
            "score": round(float(c.get("rerank", c["rrf"])), 4),
            "src": c["src"], "path": c["rel"], "file": c["rel"], "line": c["line"],
            "heading": c["heading"], "snippet": snippet(c["text"], int(cfg_s.get("max_snippet", 260))),
            "cos": round(c["cos"], 3), "bm25": round(c["bm25"], 2),
            "date": _date_of(c["src"], c["rel"], c["text"]),
            "kind": c["kind"],
            "abs": c["abs"], "source_mode": c["source_mode"], "card_files": c["card_files"],
        })
    info = {"ms": int((time.time() - t0) * 1000), "ms_retrieve": int(t_retrieve * 1000),
            "ms_rerank": int(t_rerank * 1000), "ms_rerank_service": ms_rr,
            "reranked": bool(t_rerank),
            "ms_snapshot_build": int(round(ms_snapshot_build)),
            "snapshot_cache": snapshot_state,
            "ms_sparse_score": int(round(ms_sparse)),
            "ms_embed_query": int(round(ms_embed)),
            "ms_embed_queue_infer": embed_detail.get("queue_infer"),
            "ms_dense_score": int(round(ms_dense)),
            "ms_fusion": int(round(ms_fusion))}
    return hits, info

def format_hits(hits, meta=None):
    if not hits:
        return "（没有命中）"
    lines = []
    for h in hits:
        stamp = ("（%s）" % h["date"]) if h.get("date") else ""
        lines.append("%d. %s:%d · %s%s" % (h["rank"], h["path"], h["line"], h["heading"], stamp))
        lines.append("   " + h["snippet"])
    return "\n".join(lines)


# ---------------------------------------------------------------- outline
# 「归纳层」：不调用任何模型，只从索引结构派生主题地图
#   - markdown 用 # 标题（chunker 已写进 heading）
#   - decisions.md 这类要点式文件，取块文本开头的 **粗体标题**
#   - 代码块取 heading（kind + 符号名）
# 每个主题都带一个可核对的 path:line，保证「归纳」也能回到原文。
_BOLD_RE = re.compile(r"\*\*(.{2,48}?)\*\*")
_TOPIC_SKIP = {"更新", "近期增量", "目录", "总结", "概述", "简介", "说明", "参考", "备注"}


def _clean_topic(raw):
    """把标题收拾成短主题：去编号前缀、去破折号/括号后的解释、压空白、限长。"""
    t = (raw or "").strip()
    t = re.sub(r"^#+\s*", "", t)
    t = re.sub(r"^(?:[0-9]+(?:\.[0-9]+)*\.?\s*|[A-Za-z][\.、)]\s*|P[0-9]\s*[—\-–]+\s*)", "", t)
    t = re.split(r"[—–（(，,;；|]", t)[0].strip()
    t = re.sub(r"\s+", " ", t)
    return t[:24].strip()


def _topic_of(meta_row):
    head = (meta_row.get("heading") or "").strip()
    if head:
        topic = _clean_topic(head)
        if len(topic) >= 2:
            return topic
    text = meta_row.get("text") or ""
    match = _BOLD_RE.search(text[:200])
    if match:
        topic = _clean_topic(match.group(1))
        if len(topic) >= 2:
            return topic
    flat = re.sub(r"\s+", " ", text).strip()
    return _clean_topic(flat[:40]) if flat else ""


def outline(cfg, src=None, per_src=6, min_count=1, idx=None):
    """返回 {sources:[{name,label,files,chunks,topics:[{topic,count,at}]}], ms, chunks}"""
    import time as _time
    t0 = _time.time()
    if idx is None:
        idx = load_index(cfg)
    meta = idx["meta"]
    stats = _load_json(os.path.join(paths(cfg)["dir"], "stats.json"), {})
    by_src = stats.get("by_src", {}) if isinstance(stats, dict) else {}
    labels = {s["name"]: _src_label(s) for s in all_sources(cfg)}

    groups = {}
    clusters = {}
    for row in meta:
        name = row.get("src")
        if not name:
            continue
        if src and name != src:
            continue
        rel = row.get("rel") or ""
        parts = rel.split("/")
        key = parts[-1] if len(parts) <= 2 else parts[1] + "/"
        bucket_c = clusters.setdefault(name, {})
        bucket_c[key] = bucket_c.get(key, 0) + 1
        topic = _topic_of(row)
        if not topic:
            continue
        bucket = groups.setdefault(name, {})
        item = bucket.get(topic)
        if item is None:
            item = {"count": 0, "at": "%s:%d" % (row.get("rel") or "", int(row.get("line") or 0))}
            bucket[topic] = item
        item["count"] += 1

    out = []
    fixed_names = {s["name"] for s in (cfg.get("sources") or [])}
    for name, bucket in groups.items():
        topics = [
            {"topic": topic, "count": item["count"], "at": item["at"]}
            for topic, item in bucket.items()
            if topic not in _TOPIC_SKIP and item["count"] >= min_count
        ]
        topics.sort(key=lambda x: (-x["count"], x["topic"]))
        meta_src = by_src.get(name, {})
        cluster_rows = sorted(clusters.get(name, {}).items(), key=lambda kv: -kv[1])
        out.append({
            "name": name,
            "label": labels.get(name, name),
            "kind": "fixed" if name in fixed_names else "project",
            "files": int(meta_src.get("files") or 0),
            "chunks": int(meta_src.get("chunks") or 0) or sum(t["count"] for t in topics),
            "topics": topics[: int(per_src)],
            "topic_total": len(topics),
            "clusters": [{"path": k, "chunks": v} for k, v in cluster_rows[: int(per_src)]],
        })
    # 手动登记的源（memory 等）永远排在自动登记的项目源前面：
    # 它们才是用户真正维护的知识，项目目录只是"当前正在干活的地方"，块数多但价值密度低。
    out.sort(key=lambda x: (0 if x.get("kind") == "fixed" else 1, -x["chunks"]))
    return {"sources": out, "chunks": len(meta), "ms": int((_time.time() - t0) * 1000)}


# ---------------------------------------------------------------- 只读取源内文本（read，零重建）
# S3b「展开①读磁盘」的底座：把一个源内文件按需读出来给上层/模型看，**不碰索引**。
# 安全边界（三件事都必须成立才允许读）：
#   1) 路径规范化（realpath，解开符号链接）之后必须落在某个已配置源的 root 之内 ——
#      前缀比较、Windows 下用 normcase 做到大小写不敏感；`..\..\` 与 symlink 逃逸都会
#      在 realpath 之后落到 root 之外，直接拒绝；
#   2) 只允许文本扩展名（.md/.mdx/.txt/.rst）—— 不读图片/PDF/二进制，也不读 .env 之类；
#   3) 只读不写、单次读取有字节上限，超出就截断并标 truncated，避免把 100MB 日志灌进上下文。
_READ_TEXT_EXTS = (".md", ".mdx", ".txt", ".rst")
_READ_DEFAULT_MAX_BYTES = 200000      # 默认 200KB（约 5–8 万汉字，够一段展开）
_READ_HARD_MAX_BYTES = 5 * 1024 * 1024  # 硬上限 5MB：再大就不该走 read，应该缩范围


def _read_err(code, path, message):
    return {"ok": False, "error": code, "path": path, "message": message}


def _configured_roots(cfg):
    """所有已配置源的 root，规范化（realpath + normcase）成可比较的前缀。"""
    roots = []
    for s in all_sources(cfg):
        r = s.get("root")
        if not r:
            continue
        try:
            roots.append(os.path.normcase(os.path.realpath(os.path.abspath(r))))
        except OSError:
            continue
    return roots


def _read_line_window(path, start, end):
    """流式取 [start, end] 行（1 起、含两端）。

    为什么不能先按字节截断再切行：旧实现只读前 max_bytes（默认 200KB），再在这段文本里
    切行——于是 >200KB 文件上 `--lines 4000-4010` 永远返回空（看着像「文件没有这么多行」）。
    这里按 1MB 分块流式解码、只存窗口内的行，行号定位不再受字节上限影响。

    返回 (picked, lines_total, eof_cut)：lines_total 是整份文件的行数，eof_cut 表示窗口
    越过了文件末尾（与旧 truncated 语义一致）。
    """
    picked, n, rest = [], 0, ""
    dec = codecs.getincrementaldecoder("utf-8")("replace")
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1 << 20)
            text = dec.decode(chunk) if chunk else dec.decode(b"", True)
            if rest:
                text = rest + text
            parts = text.split("\n")
            rest = parts.pop()
            for line in parts:
                n += 1
                if start <= n <= end:
                    picked.append(line.rstrip("\r"))
            if not chunk:
                break
    if rest:                       # 末行没有换行符
        n += 1
        if start <= n <= end:
            picked.append(rest.rstrip("\r"))
    return picked, n, end > n


def read_source_file(cfg, path, max_bytes=_READ_DEFAULT_MAX_BYTES, lines=None):
    """只读取源内文本文件（零重建）。

    lines=(a, b) 为 1 起、含两端的行区间；None 表示整份（受 max_bytes 约束）。
    成功：{"ok": True, "path", "root", "lines_total", "returned_lines", "truncated", "text"}
    失败：{"ok": False, "error": "not_configured_root"|"not_text"|"not_found"|"too_large", ...}
    """
    if not path or not isinstance(path, str):
        return _read_err("not_found", path, "路径为空")
    try:
        want = int(max_bytes)
    except (TypeError, ValueError):
        want = _READ_DEFAULT_MAX_BYTES
    if want <= 0:
        want = _READ_DEFAULT_MAX_BYTES
    if want > _READ_HARD_MAX_BYTES:
        return _read_err("too_large", path,
                         "max_bytes=%d 超过硬上限 %d（需要更大范围时请缩小 --lines 分几次读）"
                         % (want, _READ_HARD_MAX_BYTES))
    abs_path = os.path.abspath(path)
    try:
        real = os.path.realpath(abs_path)
    except OSError:
        real = abs_path
    key = os.path.normcase(real)
    root_hit = None
    for r in _configured_roots(cfg):
        if key == r or key.startswith(r + os.sep):
            root_hit = r
            break
    if root_hit is None:
        return _read_err("not_configured_root", path,
                         "路径不在任何已配置源的 root 之内（拒绝越界读取）")
    if not os.path.exists(real):
        return _read_err("not_found", path, "文件不存在")
    if not os.path.isfile(real):
        return _read_err("not_text", path, "不是普通文件（目录/设备）")
    ext = os.path.splitext(real)[1].lower()
    if ext not in _READ_TEXT_EXTS:
        return _read_err("not_text", path,
                         "只允许读文本文件 %s，当前是 %s" % ("/".join(_READ_TEXT_EXTS), ext or "无扩展名"))
    try:
        size = os.path.getsize(real)
    except OSError as e:
        return _read_err("not_found", path, "取文件大小失败：%s" % e)
    truncated = False
    if lines:
        try:
            a, b = int(lines[0]), int(lines[1])
        except (TypeError, ValueError, IndexError):
            return _read_err("not_text", path, "lines 参数应为 (起行, 止行)")
        if a < 1 or b < a:
            return _read_err("not_text", path, "lines 参数应为 1 起且 起行<=止行（当前 %s-%s）" % (a, b))
        try:
            picked, read_lines, eof_cut = _read_line_window(real, a, b)
        except OSError as e:
            return _read_err("not_found", path, "读取失败：%s" % e)
        text = "\n".join(picked)
        if text.startswith("\ufeff"):
            text = text[1:]
        truncated = eof_cut
        if len(text.encode("utf-8")) > want:
            # 行窗口本身也可能很大：仍然按 max_bytes 截返回文本，但不影响行号定位
            text = text.encode("utf-8")[:want].decode("utf-8", "replace")
            truncated = True
        returned = len(picked)
    else:
        try:
            with open(real, "rb") as f:
                buf = f.read(want + 1)
        except OSError as e:
            return _read_err("not_found", path, "读取失败：%s" % e)
        if len(buf) > want:
            buf = buf[:want]
            truncated = True
        text = buf.decode("utf-8", "replace")
        if text.startswith("\ufeff"):
            text = text[1:]
        all_lines = text.splitlines()
        read_lines = len(all_lines)
        returned = read_lines
    return {
        "ok": True,
        "path": abs_path,
        "root": root_hit,
        "size": size,
        "lines_total": read_lines,
        "returned_lines": returned,
        "truncated": truncated,
        "text": text,
    }
