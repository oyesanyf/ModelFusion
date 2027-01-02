# autoresearch

Autonomous LLM pretraining research in a single mutable file, modeled directly on `karpathy/autoresearch`.

Give an AI agent a small, self-contained GPT pretraining codebase and let it run experiments overnight: edit `train.py`, commit, run a fixed-wall-clock training budget, evaluate validation bits-per-byte (`val_bpb`), keep improvements, discard regressions, and iterate.

## Repository Layout

| File | Role | Mutable by Agent? |
| :--- | :--- | :--- |
| `program.md` | Research protocol and autonomous agent loop instructions | No (human-authored) |
| `prepare.py` | Immutable ground-truth data prep, BPE tokenizer, BOS-aligned dataloader, and `evaluate_bpb` oracle | **No (read-only)** |
| `train.py` | Complete GPT architecture, `MuonAdamW` optimizer, hyperparameters, and training loop | **Yes (only mutable file)** |
| `analysis.ipynb` | Experiment analysis notebook generating `progress.png`, summary statistics, and top hits | Analysis only |
| `pyproject.toml` | Project dependencies (`uv sync` works cleanly on Linux H100, Windows RTX, and CPU) | No |

## Key Concepts

- **Fixed Wall-Clock `TIME_BUDGET`**: Every experiment trains for the exact same wall-clock duration (`TIME_BUDGET` seconds from `prepare.py`, excluding initial compile/warmup steps). This makes every architectural, optimizer, or hyperparameter change directly comparable on hardware throughput vs. validation quality.
- **Validation Metric (`val_bpb`)**: `evaluate_bpb(model, tokenizer, batch_size)` computes exact bits per UTF-8 byte (`total_nats / (ln(2) * total_bytes)`), excluding 0-byte special tokens. Lower is better, and the metric is invariant to tokenization choices within `prepare.py`.
- **Experiment Ledger (`results.tsv`)**: Untracked tab-separated log of every trial (`commit`, `val_bpb`, `memory_gb`, `status`, `description`).
- **Analysis (`analysis.ipynb` & `progress.png`)**: Summarizes outcome counts, keep rate, running-minimum `val_bpb` frontier (`cummin()`), and top step-over-step improvements.

## Hardware Profiles (`AUTORESEARCH_PROFILE`)

`prepare.py` and `train.py` support `AUTORESEARCH_PROFILE` (`auto` | `h100` | `rtx8gb` | `cpu`, defaulting to `auto` via `torch.cuda.is_available()` and `torch.cuda.mem_get_info()`):

| Profile | Detection Condition | `MAX_SEQ_LEN` | `TIME_BUDGET` | `EVAL_TOKENS` | Default `DEPTH` / Batch |
| :--- | :--- | :---: | :---: | :---: | :--- |
| `h100` | CUDA free/total VRAM >= 40 GB | `2048` | `300s` | `40 * 524288` | `DEPTH=8`, `HEAD_DIM=128`, `DEVICE_BATCH_SIZE=128`, `TOTAL_BATCH_SIZE=524288` |
| `rtx8gb` | CUDA available with < 40 GB VRAM | `512` | `300s` | `65536` | `DEPTH=4`, `HEAD_DIM=64`, `DEVICE_BATCH_SIZE=4`, `TOTAL_BATCH_SIZE=16384` |
| `cpu` | No CUDA device | `256` | `120s` | `16384` | `DEPTH=2`, `HEAD_DIM=64`, `DEVICE_BATCH_SIZE=2`, `TOTAL_BATCH_SIZE=2048` |

Environment overrides are also supported without editing `prepare.py`:
- `AUTORESEARCH_MAX_SEQ_LEN`
- `AUTORESEARCH_TIME_BUDGET`
- `AUTORESEARCH_EVAL_TOKENS`
- `AUTORESEARCH_VOCAB_SIZE`
- `AUTORESEARCH_CACHE_DIR`

## Quick Start

1. **Install dependencies**:
   ```bash
   uv sync
   # On Linux H100 with FlashAttention-3 & rustbpe:
   # uv sync --extra cuda
   ```

2. **Prepare dataset shards & BPE tokenizer**:
   ```bash
   # Download karpathy/climbmix-400b-shuffle shards + train 8192-vocab BPE tokenizer:
   python prepare.py --num-shards 10
   # Or build real Parquet shards from a local text/markdown/code corpus:
   # python prepare.py --local-corpus ./corpus_dir
   ```

3. **Run baseline training**:
   ```bash
   python train.py
   ```

4. **Start an autonomous research session**:
   Point your AI coding agent at `program.md` and let it iterate on `train.py`.
