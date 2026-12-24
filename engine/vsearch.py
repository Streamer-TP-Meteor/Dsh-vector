# -*- coding: utf-8 -*-
"""vector-memory 命令行

  python vsearch.py index [--force] [--only 源]  增量建/更新索引（--force 复用向量缓存）
  python vsearch.py index --reembed      彻底重编码（忽略向量缓存/断点，约数小时）
  python vsearch.py search "查询" [-k 5] [--no-rerank] [--src memory] [--json]
  python vsearch.py status               索引 + 服务状态
  python vsearch.py serve --start|--stop  手动启停本地服务
  python vsearch.py read --path <文件> [--max-bytes N] [--lines A-B]
                                         只读源内文本文件（零重建，路径必须在源 root 内）

用任何带 numpy 的 python 都能跑（默认不需要 torch；模型推理在 vecserve.py 的 python 里）。
"""
import os, sys, json, argparse

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stderr.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import vindex


def cmd_index(cfg, a):
    only = [x.strip() for x in (getattr(a, "only", None) or "").split(",") if x.strip()] or None
    files = [x for x in (getattr(a, "files", None) or []) if x] or None
    st = None
    # 单写者锁：两个索引进程同时写同一份索引会互相覆盖；中途被 SIGTERM 也只会留下临时文件，
    # 最终文件仍是旧的完整索引（审计 PY-01）。
    with vindex.index_lock(vindex.paths(cfg)):
        st = vindex.build_index(cfg, force=a.force, verbose=not a.quiet, only=only, files=files,
                                reembed=getattr(a, "reembed", False))
    if a.json:
        print(json.dumps(st, ensure_ascii=False))
    else:
        print("索引完成：%d 个文件（变更 %d）、%d 块（新增 %d / 复用 %d）、%d 维、%.1fs"
              % (st["files"], st["files_changed"], st["chunks"], st["new"], st["reused"], st["dim"], st["seconds"]))


def cmd_search(cfg, a):
    use_rerank = True if a.rerank else (False if a.no_rerank else None)
    srcs = [x.strip() for x in (a.srcs or "").split(",") if x.strip()] or None
    # CLI 是一次性的进程：常驻服务不在时走旧 BM25 兜底，不要为一条查询重建整份
    # SparseSnapshot（60k 级索引要十几到二十多秒且多占一大块内存，反而比 3.1.0 慢）。
    hits, info = vindex.search(cfg, a.query, k=a.k, use_rerank=use_rerank, src=a.src,
                               srcs=srcs, verbose=a.verbose, snapshot=False)
    if a.json:
        print(json.dumps({"hits": hits, "info": info}, ensure_ascii=False, indent=1))
        return
    print(vindex.format_hits(hits))
    print("\n[%dms · %s · %d 块索引]" % (info["ms"], "已重排" if info.get("reranked") else "RRF 融合", _n_chunks(cfg)))


def _n_chunks(cfg):
    p = vindex.paths(cfg)
    try:
        with open(p["meta"], encoding="utf-8") as f:
            return sum(1 for _ in f)
    except Exception:
        return 0


def cmd_outline(cfg, a):
    res = vindex.outline(cfg, src=a.src, per_src=a.per_src)
    if a.json:
        print(json.dumps(res, ensure_ascii=False, indent=1))
        return
    for s in res["sources"]:
        print("%s  %d 文件 / %d 块  (%d 个主题)" % (s["label"], s["files"], s["chunks"], s["topic_total"]))
        if s.get("clusters"):
            print("  目录：" + "、".join("%s(%d)" % (c["path"], c["chunks"]) for c in s["clusters"]))
        if s["topics"]:
            print("  主题：" + "、".join("%s(%d)" % (t["topic"], t["count"]) for t in s["topics"]))
    print("（共 %d 块，%dms）" % (res["chunks"], res["ms"]))


def cmd_status(cfg, a):
    p = vindex.paths(cfg)
    st = {}
    try:
        with open(os.path.join(p["dir"], "stats.json"), encoding="utf-8") as f:
            st = json.load(f)
    except Exception:
        pass
    h = vindex.health(cfg)
    out = {
        "data_dir": cfg["data_dir"],
        "index": st or "（还没建索引）",
        "service": h or "（未运行，首次检索会自动拉起）",
        "config": vindex.CFG_PATH,
    }
    print(json.dumps(out, ensure_ascii=False, indent=1))


def _parse_lines(spec):
    """--lines 解析成 (起行, 止行)，1 起、含两端。"""
    if not spec:
        return None
    txt = str(spec).strip().replace("～", "-").replace("—", "-")
    if "-" not in txt:
        raise SystemExit("--lines 需要 A-B 形式（例如 1-40），收到：%s" % spec)
    a, b = txt.split("-", 1)
    try:
        a, b = int(a.strip()), int(b.strip())
    except ValueError:
        raise SystemExit("--lines 的行号必须是整数（例如 1-40），收到：%s" % spec)
    if a < 1 or b < a:
        raise SystemExit("--lines 需满足 1 <= 起行 <= 止行，收到：%s" % spec)
    return (a, b)


def cmd_read(cfg, a):
    """只读取源内文本文件（零重建、只读）。默认就输出 JSON，错误码给机器判。"""
    r = vindex.read_source_file(cfg, a.path, max_bytes=a.max_bytes, lines=_parse_lines(a.lines))
    print(json.dumps(r, ensure_ascii=False, indent=1))
    if not r.get("ok"):
        sys.exit(1)


def cmd_serve(cfg, a):
    if a.stop:
        want = getattr(a, "if_watch_pid", None)
        if want is None:
            # 旧调用（不带 --if-watch-pid）：行为一字不改。
            try:
                print(json.dumps(vindex.stop_service(cfg),
                                 ensure_ascii=False))
            except Exception as e:
                print("服务未在运行（%s）" % e)
            return
        # 带所有权校验：只关 watch_pid 与自己相符的那个实例，不符就跳过（exit 0）。
        try:
            print(json.dumps(vindex.stop_service(cfg, if_watch_pid=want), ensure_ascii=False))
        except Exception as e:
            print("服务未在运行（%s）" % e)
        return
    # M1-watchpid：--start 可以显式指定「跟随哪个宿主」或 --no-watch（不跟随任何宿主）。
    # 命令行参数优先于环境变量 VECTOR_MEMORY_WATCH_PID：插件退出钩子之类要把服务
    # 绑到别的进程上时，靠参数传，不靠污染子进程环境。
    watch_pid = getattr(a, "watch_pid", None)
    if getattr(a, "no_watch", False):
        watch_pid = 0
    h = vindex.ensure_service(cfg, verbose=True, watch_pid=watch_pid)
    print(json.dumps(h, ensure_ascii=False))


def main():
    ap = argparse.ArgumentParser(prog="vsearch")
    ap.add_argument("--config", default=None)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("index", help="增量建索引")
    p.add_argument("--force", action="store_true",
                   help="全量重建：清空 meta/manifest 后重切全部文件，但复用内容向量缓存（11k 块约十几秒）")
    p.add_argument("--reembed", action="store_true",
                   help="彻底重编码：连向量缓存与断点续算都不用，每块都过模型（11k 块约 1.3–2.7 小时）；"
                        "隐含 --force，不能与 --only/--files 同用")
    p.add_argument("--quiet", action="store_true")
    p.add_argument("--json", action="store_true")
    p.add_argument("--only", default="", help="只更新指定源（项目标签或源名，逗号分隔）")
    p.add_argument("--files", action="append", default=None,
                   help="只重建这些文件或目录（可重复）；不能与 --force/--only 同用")
    p.set_defaults(fn=cmd_index)

    p = sub.add_parser("search", help="混合检索")
    p.add_argument("query")
    p.add_argument("-k", type=int, default=None)
    p.add_argument("--rerank", action="store_true", help="启用 Qwen3-Reranker 重排（CPU 上约 +8–20s/次）")
    p.add_argument("--no-rerank", action="store_true", help="强制不重排（默认即不重排）")
    p.add_argument("--src", default=None, help="只搜某一个源（memory / harness-project / 项目名）")
    p.add_argument("--srcs", default=None, help="逗号分隔的多个源，例如 memory,proj-e-demo")
    p.add_argument("--json", action="store_true")
    p.add_argument("--verbose", action="store_true")
    p.set_defaults(fn=cmd_search)

    p = sub.add_parser("outline", help="主题地图（结构派生，不调模型）")
    p.add_argument("--src", default=None, help="只看某个源（源名或标签）")
    p.add_argument("--per-src", type=int, default=6, help="每个源列几个主题/目录，默认 6")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_outline)

    p = sub.add_parser("read", help="只读取源内文本文件（零重建、只读、路径必须落在源 root 内）")
    p.add_argument("--path", required=True, help="文件绝对路径（须在某个已配置源的 root 之内）")
    p.add_argument("--max-bytes", type=int, default=200000, dest="max_bytes",
                   help="最多读多少字节（默认 200000，硬上限 5MB）；超出截断并标 truncated")
    p.add_argument("--lines", default=None, help="只取行号区间，如 1-40（1 起、含两端）")
    p.add_argument("--json", action="store_true", help="JSON 输出（默认即 JSON，保留兼容）")
    p.set_defaults(fn=cmd_read)

    p = sub.add_parser("status", help="状态")
    p.set_defaults(fn=cmd_status)

    p = sub.add_parser("serve", help="启停本地服务")
    p.add_argument("--start", action="store_true")
    p.add_argument("--stop", action="store_true")
    p.add_argument("--watch-pid", type=int, default=None, dest="watch_pid",
                   help="启动时跟随该进程（宿主 PID），它退出后服务优雅关闭；缺省读环境变量")
    p.add_argument("--no-watch", action="store_true", dest="no_watch",
                   help="不跟随任何宿主进程（只靠空闲退出回收）")
    p.add_argument("--if-watch-pid", type=int, default=None, dest="if_watch_pid",
                   help="仅当服务的 watch_pid 等于该值时才关闭（退出钩子用，防误杀别人的实例）")
    p.set_defaults(fn=cmd_serve)

    a = ap.parse_args()
    cfg = vindex.load_config(a.config)
    a.fn(cfg, a)


if __name__ == "__main__":
    main()
