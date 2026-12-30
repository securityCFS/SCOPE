#!/usr/bin/env python3
"""
Query SCOPE Bridge rolling compute occupancy & average utilization diagnostics
(/api/resource-stats/diagnose), with automatic zero-dependency fallback to
multi-sample local `nvidia-smi` + `/proc` sampling when executed directly on
a standalone compute node without a local SCOPE Bridge.
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request


def round1(val):
    if val is None:
        return None
    return round(float(val), 1)


def fmt_pct(val):
    return "—" if val is None else f"{val}%"


def fetch_bridge_diagnostics(bridge_url, window, host, cwd, only_actionable, timeout_sec):
    qs = {"window": window}
    if host:
        qs["host"] = host
    if cwd:
        qs["cwd"] = cwd
    if only_actionable:
        qs["onlyActionable"] = "1"
    base = bridge_url.rstrip("/")
    url = f"{base}/api/resource-stats/diagnose?{urllib.parse.urlencode(qs)}"
    parsed = urllib.parse.urlparse(base)
    is_loopback = (parsed.hostname or "").lower() in ("127.0.0.1", "localhost", "::1")
    opener = (
        urllib.request.build_opener(urllib.request.ProxyHandler({}))
        if is_loopback
        else urllib.request.build_opener()
    )
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    with opener.open(req, timeout=timeout_sec) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def read_proc_cpu_ticks():
    try:
        with open("/proc/stat", "r", encoding="utf-8") as f:
            parts = f.readline().strip().split()
        if len(parts) < 5 or parts[0] != "cpu":
            return None
        vals = [int(x) for x in parts[1:]]
        idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
        return sum(vals), idle
    except OSError:
        return None


def read_proc_mem():
    total_kb = avail_kb = None
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("MemTotal:"):
                    total_kb = int(line.split()[1])
                elif line.startswith("MemAvailable:"):
                    avail_kb = int(line.split()[1])
                if total_kb is not None and avail_kb is not None:
                    break
        if total_kb and total_kb > 0:
            used_kb = max(0, total_kb - (avail_kb or 0))
            return (
                int(round(used_kb / 1024.0)),
                int(round(total_kb / 1024.0)),
                int(round((used_kb / float(total_kb)) * 100.0)),
            )
    except OSError:
        pass
    return None, None, None


def sample_local_node(sample_sec=8.0, interval_sec=2.0):
    rounds = max(2, int(round(max(1.0, sample_sec) / max(0.5, interval_sec))) + 1)
    gpu_samples = {}
    cpu_pcts = []
    prev_ticks = read_proc_cpu_ticks()

    for step in range(rounds):
        if step > 0:
            time.sleep(max(0.5, interval_sec))
        cur_ticks = read_proc_cpu_ticks()
        if prev_ticks and cur_ticks and (cur_ticks[0] - prev_ticks[0]) > 0:
            dt = cur_ticks[0] - prev_ticks[0]
            di = max(0, cur_ticks[1] - prev_ticks[1])
            cpu_pcts.append(max(0.0, min(100.0, (1.0 - di / float(dt)) * 100.0)))
        prev_ticks = cur_ticks

        try:
            rows = subprocess.check_output(
                [
                    "nvidia-smi",
                    "--query-gpu=index,uuid,name,memory.used,memory.total,utilization.gpu,utilization.memory",
                    "--format=csv,noheader,nounits",
                ],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=6,
            ).splitlines()
        except Exception:
            rows = []

        for row in rows:
            parts = [p.strip() for p in row.split(",")]
            if len(parts) < 7 or not parts[0].isdigit():
                continue
            idx = int(parts[0])
            uuid = parts[1]
            name = parts[2]
            used = int(float(parts[3])) if parts[3].replace(".", "", 1).isdigit() else 0
            total = int(float(parts[4])) if parts[4].replace(".", "", 1).isdigit() else 0
            g_util = float(parts[5]) if parts[5].replace(".", "", 1).isdigit() else 0.0
            m_util = float(parts[6]) if parts[6].replace(".", "", 1).isdigit() else 0.0
            v_pct = (used / float(total) * 100.0) if total > 0 else 0.0
            rec = gpu_samples.setdefault(
                idx,
                {"uuid": uuid, "name": name, "used": [], "total": total, "v_pct": [], "g_util": [], "m_util": []},
            )
            rec["used"].append(used)
            rec["v_pct"].append(v_pct)
            rec["g_util"].append(g_util)
            rec["m_util"].append(m_util)

    uuid_to_idx = {v["uuid"]: idx for idx, v in gpu_samples.items()}
    pids_by_gpu = {}
    try:
        app_rows = subprocess.check_output(
            ["nvidia-smi", "--query-compute-apps=pid,gpu_uuid,used_gpu_memory", "--format=csv,noheader,nounits"],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=5,
        ).splitlines()
        for row in app_rows:
            parts = [p.strip() for p in row.split(",")]
            if len(parts) >= 2 and parts[0].isdigit():
                g_idx = uuid_to_idx.get(parts[1])
                if g_idx is not None:
                    pids_by_gpu.setdefault(g_idx, []).append(int(parts[0]))
    except Exception:
        pass

    cores = os.cpu_count() or 1
    try:
        load1 = round(os.getloadavg()[0], 2)
    except (AttributeError, OSError):
        load1 = None
    cpu_avg = round1(sum(cpu_pcts) / len(cpu_pcts)) if cpu_pcts else (round1(min(100.0, load1 / cores * 100.0)) if load1 is not None else 0.0)
    cpu_cur = round1(cpu_pcts[-1]) if cpu_pcts else cpu_avg
    cpu_peak = round1(max(cpu_pcts)) if cpu_pcts else cpu_avg
    ram_used, ram_total, ram_pct = read_proc_mem()

    classified = []
    idle_indices = []
    under_indices = []
    alerts = []
    hostname = os.uname().nodename if hasattr(os, "uname") else "localhost"

    for idx in sorted(gpu_samples.keys()):
        g = gpu_samples[idx]
        pids = sorted(set(pids_by_gpu.get(idx, [])))
        v_cur = round1(g["v_pct"][-1])
        v_avg = round1(sum(g["v_pct"]) / len(g["v_pct"]))
        v_peak = round1(max(g["v_pct"]))
        u_cur = round1(g["g_util"][-1])
        u_avg = round1(sum(g["g_util"]) / len(g["g_util"]))
        u_peak = round1(max(g["g_util"]))
        m_avg = round1(sum(g["m_util"]) / len(g["m_util"]))
        used_mib = g["used"][-1]
        total_mib = g["total"]
        headroom = round1(max(1.0, (total_mib * 0.82) / max(used_mib, 512))) if total_mib > 0 and used_mib > 0 else None

        if ((not pids and used_mib < 512 and v_cur < 5 and u_cur < 5 and u_avg < 5) or (used_mib < 512 and v_cur < 5 and v_avg < 5 and u_cur < 5 and u_avg < 5 and u_peak < 15)):
            state, bottleneck, alloc = "truly_idle", None, True
            idle_indices.append(idx)
        elif (v_cur >= 10 or v_avg >= 10 or used_mib >= 2048) and u_avg < 10 and u_peak < 25:
            state, bottleneck, alloc = "vram_hoarding_idle_compute", "stalled_or_sequential_low_compute", False
            under_indices.append(idx)
            alerts.append({
                "severity": "warning",
                "kind": state,
                "host": hostname,
                "summary": f"GPU {idx} holds {used_mib} MiB ({v_avg}% VRAM) with only {u_avg}% avg SM compute (PIDs {pids}).",
            })
        elif u_avg < 35 and m_avg < 35:
            cpu_bound = (cpu_avg or 0) >= 65 or (load1 is not None and load1 >= cores * 0.75)
            bottleneck = "cpu_or_dataloader_bottleneck" if cpu_bound else ("underbatched_low_occupancy" if v_avg < 45 else "sync_or_io_stall")
            state, alloc = "underutilized_compute", False
            under_indices.append(idx)
            alerts.append({
                "severity": "warning",
                "kind": bottleneck,
                "host": hostname,
                "summary": f"GPU {idx} underutilized ({bottleneck}): avg SM={u_avg}%, avg VRAM={v_avg}%, headroom={headroom}x.",
            })
        else:
            state, bottleneck, alloc = ("well_saturated" if u_avg >= 65 or m_avg >= 50 else "healthy_active"), None, False

        classified.append({
            "index": idx,
            "name": g["name"],
            "memoryUsedMiB": used_mib,
            "memoryTotalMiB": total_mib,
            "vramCurrentPct": v_cur,
            "vramAvgPct": v_avg,
            "vramPeakPct": v_peak,
            "gpuUtilCurrentPct": u_cur,
            "gpuUtilAvgPct": u_avg,
            "gpuUtilPeakPct": u_peak,
            "memUtilAvgPct": m_avg,
            "samples": len(g["g_util"]),
            "activePids": pids,
            "state": state,
            "bottleneck": bottleneck,
            "allocatable": alloc,
            "headroomFactor": headroom,
        })

    placement = []
    if idle_indices:
        first_idle = next((c for c in classified if c["state"] == "truly_idle"), classified[0])
        placement.append({
            "host": hostname,
            "hostname": hostname,
            "gpuModel": first_idle["name"],
            "trulyIdleGpuCount": len(idle_indices),
            "totalGpuCount": len(classified),
            "trulyIdleGpuIndices": idle_indices,
            "suggestedCudaVisibleDevices": ",".join(str(i) for i in idle_indices),
            "perGpuVramMiB": first_idle["memoryTotalMiB"],
            "totalFreeIdleVramMiB": len(idle_indices) * first_idle["memoryTotalMiB"],
            "transientPauseGpuIndices": [],
            "hostCpuAvgPct": cpu_avg,
            "hostCpuCores": cores,
            "hostRamFreeMiB": max(0, ram_total - ram_used) if (ram_total is not None and ram_used is not None) else None,
            "fullNodeIdle": len(idle_indices) == len(classified),
        })

    g_cur_all = round1(sum(c["gpuUtilCurrentPct"] for c in classified) / len(classified)) if classified else None
    g_avg_all = round1(sum(c["gpuUtilAvgPct"] for c in classified) / len(classified)) if classified else None
    g_peak_all = round1(max(c["gpuUtilPeakPct"] for c in classified)) if classified else None
    v_cur_all = round1(sum(c["vramCurrentPct"] for c in classified) / len(classified)) if classified else None
    v_avg_all = round1(sum(c["vramAvgPct"] for c in classified) / len(classified)) if classified else None

    return {
        "ok": True,
        "source": "local-nvidia-smi-fallback",
        "window": f"local-{int(sample_sec)}s",
        "clusterSummary": {
            "onlineHosts": 1,
            "gpuHosts": 1 if classified else 0,
            "totalCores": cores,
            "totalGpus": len(classified),
            "trulyIdleGpus": len(idle_indices),
            "transientPauseGpus": 0,
            "underutilizedGpus": len(under_indices),
            "healthyActiveGpus": len(classified) - len(idle_indices) - len(under_indices),
            "idleFullNodes": [hostname] if classified and len(idle_indices) == len(classified) else [],
            "clusterGpuComputeAvgPct": g_avg_all,
            "clusterVramAvgPct": v_avg_all,
            "clusterCpuAvgPct": cpu_avg,
        },
        "placementRecommendations": placement,
        "alerts": alerts,
        "hosts": [
            {
                "host": hostname,
                "hostname": hostname,
                "status": "idle_node" if classified and len(idle_indices) == len(classified) else ("partially_idle" if idle_indices else "active"),
                "gpuCount": len(classified),
                "trulyIdleGpuIndices": idle_indices,
                "suggestedCudaVisibleDevices": ",".join(str(i) for i in idle_indices) if idle_indices else None,
                "cpu": {"currentPct": cpu_cur, "avgPct": cpu_avg, "peakPct": cpu_peak, "cores": cores, "load1": load1},
                "ram": {"usedMiB": ram_used, "totalMiB": ram_total, "currentPct": ram_pct, "avgPct": ram_pct},
                "gpuCompute": {"currentPct": g_cur_all, "avgPct": g_avg_all, "peakPct": g_peak_all},
                "vram": {"currentPct": v_cur_all, "avgPct": v_avg_all},
                "gpus": classified,
                "workloads": [],
            }
        ],
    }


def render_markdown(data):
    cs = data.get("clusterSummary") or {}
    lines = [
        f"# SCOPE Compute Occupancy & Rolling Utilization (`window={data.get('window')}`)",
        "",
        f"- **Online Hosts**: {cs.get('onlineHosts')} ({cs.get('gpuHosts')} GPU hosts, {cs.get('totalGpus')} total GPUs, {cs.get('totalCores')} CPU cores)",
        f"- **GPU Breakdown**: **{cs.get('trulyIdleGpus')} truly idle** | {cs.get('healthyActiveGpus')} healthy active | **{cs.get('underutilizedGpus')} underutilized** | {cs.get('transientPauseGpus')} in transient checkpoint/eval pause",
        f"- **Cluster Rolling Averages**: GPU Compute **{cs.get('clusterGpuComputeAvgPct')}%** | VRAM **{cs.get('clusterVramAvgPct')}%** | CPU **{cs.get('clusterCpuAvgPct')}%**",
    ]
    if cs.get("idleFullNodes"):
        lines.append(f"- **100% Idle Full GPU Nodes**: `{', '.join(cs['idleFullNodes'])}`")

    recs = data.get("placementRecommendations") or []
    if recs:
        lines.extend([
            "",
            "## Placement Recommendations (Truly Idle GPUs)",
            "| Host | GPU Model | Free Idle GPUs | Suggested `CUDA_VISIBLE_DEVICES` | Free VRAM / GPU | Host CPU Avg |",
            "| :--- | :--- | :--- | :--- | :--- | :--- |",
        ])
        for r in recs:
            tag = " *(Full Node)*" if r.get("fullNodeIdle") else ""
            lines.append(
                f"| `{r['host']}`{tag} | {r.get('gpuModel')} | {r['trulyIdleGpuCount']} / {r['totalGpuCount']} | `{r['suggestedCudaVisibleDevices']}` | {r.get('perGpuVramMiB')} MiB | {fmt_pct(r.get('hostCpuAvgPct'))} |"
            )

    alerts = data.get("alerts") or []
    if alerts:
        lines.extend(["", "## Actionable Alerts & Bottlenecks"])
        for a in alerts[:20]:
            lines.append(f"- **[{a.get('severity', 'info').upper()} · `{a.get('kind')}`]** {a.get('summary')}")

    hosts = data.get("hosts") or []
    if hosts:
        lines.extend([
            "",
            "## Per-Host Rolling Utilization Summary",
            "| Host | Status | GPUs (Idle / Total) | GPU Compute (Cur / Avg / Peak) | VRAM (Cur / Avg) | CPU (Cur / Avg) |",
            "| :--- | :--- | :--- | :--- | :--- | :--- |",
        ])
        for h in hosts:
            gc = h.get("gpuCompute") or {}
            vr = h.get("vram") or {}
            cp = h.get("cpu") or {}
            idle_n = len(h.get("trulyIdleGpuIndices") or [])
            lines.append(
                f"| `{h['host']}` | `{h.get('status')}` | {idle_n} / {h.get('gpuCount', 0)} | "
                f"{fmt_pct(gc.get('currentPct'))} / **{fmt_pct(gc.get('avgPct'))}** / {fmt_pct(gc.get('peakPct'))} | "
                f"{fmt_pct(vr.get('currentPct'))} / **{fmt_pct(vr.get('avgPct'))}** | "
                f"{fmt_pct(cp.get('currentPct'))} / **{fmt_pct(cp.get('avgPct'))}** |"
            )
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description="Inspect SCOPE cluster GPU occupancy and average utilization.")
    parser.add_argument("--bridge-url", default=os.environ.get("SCOPE_BRIDGE_URL", "http://127.0.0.1:4815"))
    parser.add_argument("--window", default="1h", choices=["15m", "1h", "6h", "24h"])
    parser.add_argument("--host", default="", help="Optional host alias or comma-separated aliases")
    parser.add_argument("--cwd", default="", help="Optional experiment directory filter")
    parser.add_argument("--only-actionable", action="store_true", help="Show only idle or underutilized hosts")
    parser.add_argument("--local-only", action="store_true", help="Sample local nvidia-smi directly instead of SCOPE Bridge")
    parser.add_argument("--sample-sec", type=float, default=8.0, help="Sampling duration in seconds for local fallback")
    parser.add_argument("--interval-sec", type=float, default=2.0, help="Sampling interval in seconds for local fallback")
    parser.add_argument("--timeout", type=float, default=8.0, help="HTTP timeout in seconds for SCOPE Bridge")
    parser.add_argument("--json", action="store_true", help="Emit raw JSON instead of Markdown summary")
    args = parser.parse_args()

    data = None
    if not args.local_only:
        try:
            data = fetch_bridge_diagnostics(
                args.bridge_url, args.window, args.host, args.cwd, args.only_actionable, args.timeout
            )
        except (urllib.error.URLError, TimeoutError, OSError, ValueError):
            data = None

    if not data or not data.get("ok"):
        data = sample_local_node(sample_sec=args.sample_sec, interval_sec=args.interval_sec)

    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
    else:
        print(render_markdown(data))


if __name__ == "__main__":
    main()
