# autoresearch

This is an experiment to have the LLM do its own research.

## Setup

To set up a new experiment, work with the user to:

1. **Agree on a run tag**: propose a tag based on today's date (e.g. `mar5`). The branch `autoresearch/<tag>` must not already exist — this is a fresh run.
2. **Create the branch**: `git checkout -b autoresearch/<tag>` from current master/main.
3. **Read the in-scope files**: The repo is small. Read these files for full context:
   - `README.md` — repository context and hardware profiles.
   - `prepare.py` — fixed constants, data prep, tokenizer, dataloader, evaluation. Do not modify.
   - `train.py` — the file you modify. Model architecture, optimizer, training loop.
4. **Verify data exists**: Check that `~/.cache/autoresearch/` (or `$AUTORESEARCH_CACHE_DIR`) contains data shards and a tokenizer (`tokenizer.pkl` and `token_bytes.pt`). If not, tell the human or run `python prepare.py` (or `python prepare.py --local-corpus <path>` if operating offline).
5. **Initialize `results.tsv`**: Create `results.tsv` with just the header row (`commit\tval_bpb\tmemory_gb\tstatus\tdescription`). The baseline will be recorded after the first run.
6. **Confirm and go**: Confirm setup looks good with the human, then start the experiment loop.

Once confirmed, kick off the baseline run first (`python train.py > run.log 2>&1`) and record it before making any edits.

## Experimentation

Each experiment runs for a fixed wall-clock training time budget (`TIME_BUDGET` defined in `prepare.py`). You launch it simply as: `python train.py > run.log 2>&1`.

**What you CAN do:**
- Modify `train.py` — this is the only file you edit. Everything is fair game: architecture, optimizer, hyperparameters, activation functions, normalization, learning rate schedule, batch size, initialization, depth/aspect ratio, sliding-window pattern, weight decay, momentum, etc.

**What you CANNOT do:**
- Modify `prepare.py`. It is read-only. It contains the fixed evaluation, data loading, tokenizer, and training constants (`TIME_BUDGET`, `MAX_SEQ_LEN`, `EVAL_TOKENS`, `VOCAB_SIZE`).
- Install new packages or add external dependencies beyond `pyproject.toml`.
- Modify the evaluation harness (`evaluate_bpb` is the immutable ground-truth oracle).

**The goal is simple: get the lowest `val_bpb`.** Since the time budget is fixed, you don't even have to worry about training time — it's always the same wall-clock budget. Everything is fair game as long as the code is valid, finishes cleanly within budget, and stays within memory limits.

**VRAM / Memory**: Memory is a soft constraint. Some increase is acceptable for meaningful `val_bpb` gains, but avoid OOM crashes or ridiculous memory bloat.

**Simplicity criterion**: All else being equal, simpler is better. A small improvement that adds ugly complexity is not worth it. Conversely, removing something and getting equal or better results is a great outcome — that's a simplification win. When evaluating whether to keep a change, weigh the complexity cost against the improvement magnitude. A 0.001 `val_bpb` improvement that adds 20 lines of hacky code? Probably not worth it. A 0.001 `val_bpb` improvement from deleting code? Definitely keep. An improvement of ~0 but much simpler code? Keep.

**The first run**: Your very first run should always be to establish the baseline, so you will run the training script as is.

## Output format

Once the script finishes it prints a summary like this:

```text
---
val_bpb:          0.997900
training_seconds: 300.1
total_seconds:    325.9
peak_vram_mb:     45060.2
mfu_percent:      39.80
total_tokens_M:   499.6
num_steps:        953
num_params_M:     50.3
depth:            8
```

Note that the script is configured to always stop after `TIME_BUDGET` seconds of training, so depending on the computing platform of this computer the numbers might look different. You can extract the key metric from the log file:

```bash
grep "^val_bpb:" run.log
```

## Logging results

When an experiment is done, log it to `results.tsv` (tab-separated values, NOT comma-separated).

The TSV has a header and 5 columns:

```text
commit	val_bpb	memory_gb	status	description
```

1. git commit hash (short, 7 chars)
2. `val_bpb` achieved (e.g. `1.234567`) — use `0.000000` for crashes
3. peak memory in GB, rounded to .1f (e.g. `12.3` — divide `peak_vram_mb` by 1024) — use `0.0` for crashes
4. status: `keep`, `discard`, or `crash`
5. short text description of what this experiment tried

Example:

```text
commit	val_bpb	memory_gb	status	description
a1b2c3d	0.997900	44.0	keep	baseline
b2c3d4e	0.993200	44.2	keep	increase LR to 0.04
c3d4e5f	1.005000	44.0	discard	switch to GeLU activation
d4e5f6g	0.000000	0.0	crash	double model width (OOM)
```

Do NOT commit `results.tsv` — leave it untracked by git (it is listed in `.gitignore`).

## The experiment loop

The experiment runs on a dedicated branch (e.g. `autoresearch/mar5`).

LOOP FOREVER:

1. Look at the git state: the branch and commit we are on, and what we have tried so far in `results.tsv`.
2. Tune `train.py` with an experimental idea by directly hacking the code.
3. `git commit` the change to `train.py`.
4. Run the experiment: `python train.py > run.log 2>&1` (redirect everything — do not let it flood your context).
5. Read out the results: grep `^val_bpb:` and `^peak_vram_mb:` from `run.log`.
6. If the grep output is empty, the run crashed. Run `tail -n 50 run.log` to read the Python stack trace and attempt a fix. If you can't get things to work after a few attempts, give up on that idea, log `crash` (`0.000000` / `0.0`) to `results.tsv`, and reset.
7. Record the results in `results.tsv` (NOTE: do not commit `results.tsv`, leave it untracked by git).
8. If `val_bpb` improved (lower than previous best), you **keep** the branch advance (`status = keep`).
9. If `val_bpb` is equal or worse, you `git reset --hard` back to where you started (`status = discard`, or `crash` on failure).

The idea is that you are a completely autonomous researcher trying things out. If they work, keep. If they don't, discard. And you're advancing the branch as you go, so the git history is a clean sequence of verified improvements.

**Timeout**: Each experiment should take around `TIME_BUDGET` plus startup/evaluation overhead. If a run exceeds `TIME_BUDGET + 120` seconds (or hangs without progress), kill it and treat it as a failure (`discard`/`crash` and `git reset --hard`).

**Crashes**: If a run crashes (OOM, NaN loss, syntax/shape error), use your judgment: if it's a trivial bug or typo, fix it and re-run; if the idea itself is fundamentally broken or exceeds VRAM, just log `crash`, `git reset --hard`, and move on to the next idea.

**NEVER STOP**: Once the experiment loop has begun (after the initial setup), do NOT pause to ask the human if you should continue. Do NOT ask "should I keep going?" or "is this a good stopping point?". The human might be asleep, or gone from a computer and expects you to continue working *indefinitely* until you are manually stopped. You are autonomous. If you run out of ideas, think harder — read papers/code, re-read `train.py` for new angles, try combining previous near-misses, try more radical architectural or optimizer changes. The loop runs until the human interrupts you, period.
