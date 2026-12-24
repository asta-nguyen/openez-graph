"""Compare two openez executables (for example a JIT build and an AOT build) on this machine.

    python aot-bench.py --bin trim=<path> --bin aot=<path> --project openez=<dir> \
        --project big=<dir> --out <dir> [--runs 3]

Each project must be a Git checkout; it is restored with `git checkout -- .` after the edit
runs. Every executable indexes the same project directory in turn (search results depend on
the absolute path, so a copy elsewhere would not compare like for like), with its own HOME and
registry, and the project's .openez folder is removed between executables.

Measured per executable and project: `--version`, `status`, full `reindex`, an incremental
`index` after appending a line to 30 source files, `query` and `callers` latency, and the peak
resident memory of the openez process (Linux and macOS: getrusage; Windows: PeakWorkingSetSize).
Search outputs are written to <out>/search/<bin>/ so the two executables can be diffed.
Results go to <out>/results.json, and a one-line JSON summary is printed with the prefix
AOT_BENCH_RESULT.
"""

import argparse
import difflib
import json
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import time

IS_WINDOWS = os.name == "nt"

SEARCHES = {
    "openez": [
        ["query", "indexWorkspace"],
        ["query", "where are workspaces registered"],
        ["query", "how does the update check cache the latest version"],
        ["query", "what calls getWorkspaceDb"],
        ["query", "scanner.ts"],
        ["callers", "indexWorkspace"],
        ["callees", "indexWorkspace"],
        ["outline", "packages/indexer/src/scanner.ts"],
        ["impact", "getWorkspaceDb"],
        ["routes"],
    ],
    "big": [
        ["query", "createDecorator"],
        ["query", "how are extensions activated"],
        ["query", "what calls registerSingleton"],
        ["query", "debounce"],
        ["callers", "createDecorator"],
        ["callees", "registerSingleton"],
        ["outline", "src/vs/base/common/strings.ts"],
        ["impact", "registerSingleton"],
    ],
    "huge": [
        ["query", "NewSharedInformerFactory"],
        ["query", "how does the scheduler score nodes"],
        ["query", "what calls NewSharedInformerFactory"],
        ["callers", "NewSharedInformerFactory"],
        ["outline", "pkg/scheduler/scheduler.go"],
    ],
}
LATENCY = {
    "openez": (["query", "where are workspaces registered"], ["callers", "indexWorkspace"]),
    "big": (["query", "how are extensions activated"], ["callers", "createDecorator"]),
    "huge": (["query", "how does the scheduler score nodes"], ["callers", "NewSharedInformerFactory"]),
}


def peak_rss_windows(handle) -> float:
    import ctypes
    from ctypes import wintypes

    class Counters(ctypes.Structure):
        _fields_ = [
            ("cb", wintypes.DWORD),
            ("PageFaultCount", wintypes.DWORD),
            ("PeakWorkingSetSize", ctypes.c_size_t),
            ("WorkingSetSize", ctypes.c_size_t),
            ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
            ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
            ("PagefileUsage", ctypes.c_size_t),
            ("PeakPagefileUsage", ctypes.c_size_t),
        ]

    counters = Counters()
    counters.cb = ctypes.sizeof(Counters)
    psapi = ctypes.WinDLL("psapi")
    psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD]
    if not psapi.GetProcessMemoryInfo(int(handle), ctypes.byref(counters), counters.cb):
        return float("nan")
    return counters.PeakWorkingSetSize / 1048576


def run(binary, args, cwd, home, capture=False):
    env = dict(os.environ)
    env.update(
        HOME=home,
        USERPROFILE=home,
        OPENEZ_NO_UPDATE_CHECK="1",
        EMBEDDING_PROVIDER="none",
        AI_MEMORY_REGISTRY_DB_PATH=os.path.join(home, "registry.sqlite"),
    )
    # Files instead of pipes, so a chatty stderr can never block the child.
    with tempfile.TemporaryFile() as out_file, tempfile.TemporaryFile() as err_file:
        start = time.perf_counter()
        proc = subprocess.Popen(
            [binary] + args,
            cwd=cwd,
            env=env,
            stdout=out_file if capture else subprocess.DEVNULL,
            stderr=err_file,
        )
        if IS_WINDOWS:
            proc.wait()
            ms = (time.perf_counter() - start) * 1000
            rss = peak_rss_windows(proc._handle)
        else:
            _, status, usage = os.wait4(proc.pid, 0)
            ms = (time.perf_counter() - start) * 1000
            proc.returncode = os.waitstatus_to_exitcode(status)
            # ru_maxrss is bytes on macOS and KiB on Linux.
            rss = usage.ru_maxrss / (1048576 if sys.platform == "darwin" else 1024)
        out_file.seek(0)
        err_file.seek(0)
        stdout, stderr = out_file.read(), err_file.read()
    if proc.returncode not in (0, 2, 3):
        raise RuntimeError(f"{args} exited {proc.returncode}: {stderr.decode(errors='replace')[-800:]}")
    return ms, rss, stdout.decode(errors="replace")


def median(values):
    return round(statistics.median(values), 1)


def normalize(text, root):
    for form in {root, root.replace("\\", "/")}:
        text = text.replace(form, "<ROOT>")
    text = re.sub(r"\b\d+(\.\d+)? ?ms\b", "<ms>", text)
    return text.replace("\r\n", "\n")


def edit_files(root, run_index):
    picked = []
    for base, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in (".git", ".openez", "node_modules", "vendor"))
        for name in sorted(files):
            if name.endswith((".ts", ".go")) and not name.endswith(".d.ts"):
                picked.append(os.path.join(base, name))
                if len(picked) == 30:
                    break
        if len(picked) == 30:
            break
    for i, path in enumerate(picked):
        with open(path, "a", encoding="utf-8") as fh:
            if path.endswith(".go"):
                fh.write(f"\nconst openezBenchEdit{run_index}x{i} = {run_index}\n")
            else:
                fh.write(f"\nexport const openezBenchEdit{run_index}_{i} = {run_index};\n")


def bench(name, binary, projects, out_dir, runs):
    result = {"sizeMB": round(os.path.getsize(binary) / 1048576, 1)}
    scratch = os.path.join(out_dir, "home", name)
    result["version_ms"] = median([run(binary, ["--version"], out_dir, scratch)[0] for _ in range(10)])
    for project, root in projects.items():
        home = os.path.join(out_dir, "home", name, project)
        shutil.rmtree(home, ignore_errors=True)
        os.makedirs(home)
        shutil.rmtree(os.path.join(root, ".openez"), ignore_errors=True)
        run(binary, ["init", ".", "--no-index"], root, home)
        full = [run(binary, ["reindex", "."], root, home) for _ in range(runs)]
        result[f"{project}_reindex_s"] = round(median([f[0] for f in full]) / 1000, 2)
        result[f"{project}_reindex_rssMB"] = median([f[1] for f in full])
        result[f"{project}_status_ms"] = median([run(binary, ["status", "."], root, home)[0] for _ in range(5)])
        query, callers = LATENCY[project]
        run(binary, callers, root, home)  # warm: the first graph query may rebuild the graph
        q = [run(binary, query, root, home) for _ in range(5)]
        result[f"{project}_query_ms"] = median([x[0] for x in q])
        result[f"{project}_query_rssMB"] = median([x[1] for x in q])
        result[f"{project}_callers_ms"] = median([run(binary, callers, root, home)[0] for _ in range(5)])
        search_dir = os.path.join(out_dir, "search", name)
        os.makedirs(search_dir, exist_ok=True)
        for i, args in enumerate(SEARCHES[project]):
            _, _, text = run(binary, args, root, home, capture=True)
            with open(os.path.join(search_dir, f"{project}-{i:02d}.txt"), "w", encoding="utf-8") as fh:
                fh.write(" ".join(args) + "\n" + normalize(text, root))
        inc = []
        for i in range(runs):
            edit_files(root, i)
            inc.append(run(binary, ["index", "."], root, home))
        result[f"{project}_incr30_ms"] = median([x[0] for x in inc])
        result[f"{project}_incr30_rssMB"] = median([x[1] for x in inc])
        subprocess.run(["git", "checkout", "--", "."], cwd=root, check=True)
        shutil.rmtree(os.path.join(root, ".openez"), ignore_errors=True)
        print(f"{name} {project} done", flush=True)
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin", action="append", required=True)
    parser.add_argument("--project", action="append", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--runs", type=int, default=3)
    args = parser.parse_args()
    bins = {k: os.path.abspath(v) for k, v in (item.split("=", 1) for item in args.bin)}
    projects = {k: os.path.abspath(v) for k, v in (item.split("=", 1) for item in args.project)}
    os.makedirs(args.out, exist_ok=True)

    results = {}
    for name, binary in bins.items():
        if not os.path.exists(binary):
            results[name] = {"error": "executable missing (build failed?)"}
            continue
        try:
            results[name] = bench(name, binary, projects, args.out, args.runs)
        except Exception as error:  # keep the other executable's numbers
            results[name] = {"error": str(error)[-800:]}

    names = [n for n in bins if "error" not in results[n]]
    if len(names) == 2:
        a, b = (os.path.join(args.out, "search", n) for n in names)
        differing = [f for f in sorted(os.listdir(a)) if open(os.path.join(a, f), encoding="utf-8").read() != open(os.path.join(b, f), encoding="utf-8").read()]
        results["search"] = {"compared": len(os.listdir(a)), "differing": differing}
        for name in differing:
            left = open(os.path.join(a, name), encoding="utf-8").read().splitlines()
            right = open(os.path.join(b, name), encoding="utf-8").read().splitlines()
            diff = list(difflib.unified_diff(left, right, names[0], names[1], lineterm="", n=1))
            print(f"--- search diff {name} ---\n" + "\n".join(diff[:60]), flush=True)

    with open(os.path.join(args.out, "results.json"), "w", encoding="utf-8") as fh:
        json.dump(results, fh, indent=1)
    print("AOT_BENCH_RESULT " + json.dumps(results), flush=True)


if __name__ == "__main__":
    main()
