---
name: scope-compute-utilization
description: Inspect cluster-wide and per-host GPU/CPU/VRAM occupancy, 15m/1h/6h/24h rolling average utilization, idle GPU nodes, and low-utilization training/eval bottlenecks via SCOPE (`compute_overview` MCP or `check_compute.py`). Use before launching any GPU training, RL/simulation rollout, benchmark, or hyperparameter sweep, and 3-5 minutes after launch (or during long runs) to detect idle hosts and fix low average GPU utilization.
---

# SCOPE Compute Occupancy & Experiment Utilization Audit

Experiment models frequently waste cluster capacity in two ways:
1. **Missing Idle Cluster Hosts / Sibling GPUs**: Queueing or running 1 seed at a time while an 8-GPU node (or 6 sibling GPUs on the same host) sits at `0%` average utilization, or conversely **colliding with an active job** because a single `nvidia-smi` snapshot caught `0%` SM utilization during an epoch/checkpoint pause.
2. **Running Severely Under-Utilized Experiments**: Holding GPUs for hours at `<10–30%` average SM compute (`gpuUtilAvgPct`) and `<30%` VRAM (`vramAvgPct`) due to tiny `batch_size` / `num_envs`, sequential 1-env evaluation loops, CPU `DataLoader` / simulator starvation, or hung DDP/NCCL ranks.

Always follow the **Pre-Launch Placement Gate** and **Steady-State Average Utilization Gate** below.

---

## 1. How to Query Compute Occupancy & Rolling Averages

### Option A — SCOPE MCP Tool (Preferred in Codex, Claude Code, Antigravity)
Call `compute_overview` from the `scope-subagent` MCP server:
- **Cluster-wide placement & idle-node discovery**:
  `compute_overview(window="1h")`
- **Audit your current host / experiment directory after launch**:
  `compute_overview(window="15m", host="<host-alias>", cwd="<your-project-dir>")`
- **Actionable anomalies & free capacity only**:
  `compute_overview(window="1h", onlyActionable=true)`

### Option B — CLI Script (Works via Local SCOPE Bridge OR Directly on Any Bare GPU Node)
Run the zero-dependency helper bundled with this skill:
```bash
# Cluster-wide rolling averages & bottleneck audit (via SCOPE Bridge on 127.0.0.1:4815)
python3 ~/.agents/skills/scope-compute-utilization/scripts/check_compute.py --window 1h

# Filter to specific host(s) or output machine-readable JSON
python3 ~/.agents/skills/scope-compute-utilization/scripts/check_compute.py --window 15m --host sim_eval8,baidu1 --json

# Direct multi-sample audit inside a remote SSH compute node / container (no local SCOPE Bridge required)
python3 ~/.agents/skills/scope-compute-utilization/scripts/check_compute.py --local-only --sample-sec 10 --interval-sec 2
```

---

## 2. Gate 1 — Pre-Launch Host & GPU Placement (Before Starting Any Run)

1. **Never rely on a single instant `nvidia-smi` `0%` reading**:
   - Check `transientPauseGpuIndices` / `state == "transient_pause_do_not_hijack"`. A GPU showing `0%` instant compute with `1h gpuUtilAvgPct >= 20%` (or active VRAM/PIDs) is between epochs, saving checkpoints, or evaluating — **never hijack it**.
2. **Allocate from `placementRecommendations` (`trulyIdleGpuIndices`)**:
   - `truly_idle` means `0` active compute PIDs, `<5%` VRAM, `<5%` average SM utilization, and `<15%` peak over the window.
   - If `idleFullNodes` is non-empty (e.g., an entire 8-GPU node is idle) and you have ablations, multi-seed evaluations, or multi-GPU DDP training, **dispatch across the idle node / free sibling GPUs** instead of serializing runs one by one.
   - Always pin explicit `CUDA_VISIBLE_DEVICES=<suggestedCudaVisibleDevices>` rather than defaulting blindly to GPU `0`.

---

## 3. Gate 2 — Steady-State Average Utilization Audit (3–5 Min After Launch & During Long Runs)

Once an experiment finishes compilation/warmup (`elapsedMinutes >= 3`), query `window="15m"` (and `window="1h"` for longer runs). Do **not** leave an experiment running unattended if its rolling average triggers one of these diagnoses:

| Diagnosis Code | Typical Telemetry Signature | Root Cause & Concrete Remediation |
| :--- | :--- | :--- |
| `vram_hoarding_idle_compute` | `vramAvgPct >= 10%` (or `>= 2 GiB`) while `gpuUtilAvgPct < 10%` and `peak < 25%` | **Stalled or sequential run**: Hung DDP/NCCL barrier, paused REPL/notebook holding tensors, waiting on stdin/approval, or 1-env sequential eval loop. Inspect process stack/logs immediately; vectorize eval (`num_envs >= 16–64`) or release idle GPUs. |
| `cpu_or_dataloader_bottleneck` | `gpuUtilAvgPct < 35%` while `cpu.avgPct >= 65%` (or `load1 >= 0.75 * cores`) | **CPU / env starvation**: Increase `DataLoader` `num_workers`, set `pin_memory=True` & `persistent_workers=True`, pre-decode datasets (WebDataset / mmap / shared memory), or move physics/env stepping to vectorized/GPU workers. |
| `underbatched_low_occupancy` | `gpuUtilAvgPct < 35%`, `vramAvgPct < 45%`, `cpu.avgPct < 65%` | **Under-batched GPU**: Check `estimatedBatchHeadroomFactor`. Scale `batch_size` or `num_envs` by `2x–4x` (targeting `65–85%` VRAM or `>= 60%` SM compute), enable `torch.compile` / AMP (`bf16`), or pack **2–3 parallel seeds** onto the same GPU when single-run batch size must stay fixed for algorithmic reasons. |
| `sync_or_io_stall` | `vramAvgPct >= 45%`, `cpu.avgPct < 65%`, yet `gpuUtilAvgPct < 35%` | **I/O or barrier stall**: Frequent synchronous checkpoint writes to slow network storage, inline video rendering/eval every N steps, or uneven multi-GPU rank workloads. Decouple async eval/checkpointing and lower video logging frequency. |
| `partially_idle` / idle sibling GPUs | `trulyIdleGpuIndices` non-empty on the same multi-GPU host | **Unused sibling GPUs**: Scale single-GPU training with `torchrun --nproc_per_node=<K>` or run remaining seeds/ablations concurrently on the idle sibling `CUDA_VISIBLE_DEVICES`. |

### Healthy Target Benchmarks
- **Dense / Transformer / Vision / Policy Training**: Aim for **`gpuUtilAvgPct >= 65%`** (or memory-bandwidth bound `memUtilAvgPct >= 50%`).
- **Coupled CPU-Sim + GPU-Policy RL / Robotics Eval**: Aim for **`gpuUtilAvgPct >= 40%`** via vectorized environments or multi-process parallel seed packing per GPU; if algorithmic batch size is fixed and VRAM usage is `<25%`, run multiple seeds concurrently per GPU (guarded so total VRAM stays `<= 80%`).
