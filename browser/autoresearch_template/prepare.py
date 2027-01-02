"""
Immutable ground-truth oracle for AutoResearch:
- Hardware profile detection (h100 / rtx8gb / cpu) with env overrides
- Parallel HuggingFace climbmix parquet shard downloader + local corpus builder
- Byte-level BPE tokenizer trainer (rustbpe if installed, pure-Python fast BPE fallback)
- BOS-aligned best-fit packing dataloader (100% token utilization, zero padding)
- Exact validation bits-per-byte (evaluate_bpb) oracle

DO NOT MODIFY THIS FILE during autonomous agent research runs.
"""

from __future__ import annotations

import argparse
import base64
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import math
import os
import re
import sys
import time
from typing import Iterator

import pyarrow as pa
import pyarrow.parquet as pq
import requests
import tiktoken
import torch
import torch.nn.functional as F

try:
    import regex as re_regex
except ImportError:
    re_regex = None

try:
    import rustbpe
except ImportError:
    rustbpe = None


# ---------------------------------------------------------------------------
# Hardware profile & immutable evaluation constants
# ---------------------------------------------------------------------------

def detect_hardware_profile() -> tuple[str, float]:
    """Detect hardware profile ('h100', 'rtx8gb', 'cpu') and free VRAM in GB."""
    requested = os.environ.get("AUTORESEARCH_PROFILE", "auto").strip().lower()
    free_vram_gb = 0.0
    if torch.cuda.is_available():
        try:
            free_bytes, total_bytes = torch.cuda.mem_get_info()
            free_vram_gb = free_bytes / (1024 ** 3)
            total_vram_gb = total_bytes / (1024 ** 3)
        except Exception:
            props = torch.cuda.get_device_properties(0)
            total_vram_gb = props.total_memory / (1024 ** 3)
            free_vram_gb = total_vram_gb
    else:
        total_vram_gb = 0.0

    if requested in ("h100", "rtx8gb", "cpu"):
        return requested, free_vram_gb

    if not torch.cuda.is_available():
        return "cpu", 0.0
    # Use total_vram_gb >= 40 or free_vram_gb >= 40 to distinguish datacenter >=40GB (H100/A100) vs 8GB-24GB RTX
    if free_vram_gb >= 40.0 or total_vram_gb >= 40.0:
        return "h100", free_vram_gb
    return "rtx8gb", free_vram_gb


HARDWARE_PROFILE, FREE_VRAM_GB = detect_hardware_profile()

_PROFILE_DEFAULTS = {
    "h100": {
        "MAX_SEQ_LEN": 2048,
        "TIME_BUDGET": 300,
        "EVAL_TOKENS": 40 * 524288,
    },
    "rtx8gb": {
        "MAX_SEQ_LEN": 512,
        "TIME_BUDGET": 300,
        "EVAL_TOKENS": 65536,
    },
    "cpu": {
        "MAX_SEQ_LEN": 256,
        "TIME_BUDGET": 120,
        "EVAL_TOKENS": 16384,
    },
}

_defaults = _PROFILE_DEFAULTS[HARDWARE_PROFILE]

MAX_SEQ_LEN = int(os.environ.get("AUTORESEARCH_MAX_SEQ_LEN", _defaults["MAX_SEQ_LEN"]))
TIME_BUDGET = int(os.environ.get("AUTORESEARCH_TIME_BUDGET", _defaults["TIME_BUDGET"]))
EVAL_TOKENS = int(os.environ.get("AUTORESEARCH_EVAL_TOKENS", _defaults["EVAL_TOKENS"]))
VOCAB_SIZE = int(os.environ.get("AUTORESEARCH_VOCAB_SIZE", 8192))

CACHE_DIR = os.path.expanduser(os.environ.get("AUTORESEARCH_CACHE_DIR", "~/.cache/autoresearch"))
DATA_DIR = os.path.join(CACHE_DIR, "data")
TOKENIZER_DIR = os.path.join(CACHE_DIR, "tokenizer")

BASE_URL = "https://huggingface.co/datasets/karpathy/climbmix-400b-shuffle/resolve/main"
MAX_SHARD = 6542
VAL_SHARD = 6542
VAL_FILENAME = f"shard_{VAL_SHARD:05d}.parquet"

SPECIAL_TOKENS = [
    "<|reserved_0|>",
    "<|reserved_1|>",
    "<|reserved_2|>",
    "<|reserved_3|>",
]
BOS_TOKEN = "<|reserved_0|>"

# Exact GPT-4 / Karpathy autoresearch split regex (uses \p{N}{1,2} to avoid merging long digit runs)
SPLIT_PATTERN = (
    r"""'(?i:[sdmt]|ll|ve|re)|[^\r\n\p{L}\p{N}]?+\p{L}+|\p{N}{1,2}| ?[^\s\p{L}\p{N}]++[\r\n]*|\s*[\r\n]|\s+(?!\S)|\s+"""
)
_FALLBACK_SPLIT_PATTERN = (
    r"""'(?:[sdmt]|ll|ve|re)|[^\r\n\w]?\w+|\d{1,2}| ?[^\s\w]+[\r\n]*|\s*[\r\n]|\s+(?!\S)|\s+"""
)


# ---------------------------------------------------------------------------
# Data download & local corpus ingestion
# ---------------------------------------------------------------------------

def _shard_filename(index: int) -> str:
    return f"shard_{index:05d}.parquet"


def download_single_shard(index: int) -> str:
    """Download a single parquet shard with retries and atomic .tmp rename."""
    os.makedirs(DATA_DIR, exist_ok=True)
    filename = _shard_filename(index)
    dest_path = os.path.join(DATA_DIR, filename)
    if os.path.exists(dest_path) and os.path.getsize(dest_path) > 0:
        return dest_path

    url = f"{BASE_URL}/{filename}"
    tmp_path = f"{dest_path}.tmp"
    max_attempts = 5

    for attempt in range(1, max_attempts + 1):
        try:
            with requests.get(url, stream=True, timeout=60) as resp:
                resp.raise_for_status()
                with open(tmp_path, "wb") as f:
                    for chunk in resp.iter_content(chunk_size=1024 * 1024):
                        if chunk:
                            f.write(chunk)
            os.replace(tmp_path, dest_path)
            return dest_path
        except Exception as exc:
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
            if attempt == max_attempts:
                raise RuntimeError(f"Failed to download {url} after {max_attempts} attempts: {exc}") from exc
            wait_s = 2 ** attempt
            print(f"Attempt {attempt}/{max_attempts} failed for {filename}: {exc}. Retrying in {wait_s}s...")
            time.sleep(wait_s)

    return dest_path


def download_data(num_shards: int = 10, download_workers: int = 8) -> list[str]:
    """Download VAL_SHARD plus num_shards training shards in parallel using ThreadPoolExecutor."""
    os.makedirs(DATA_DIR, exist_ok=True)
    train_indices = [i for i in range(min(num_shards, MAX_SHARD)) if i != VAL_SHARD]
    indices = [VAL_SHARD] + train_indices

    print(f"Preparing {len(indices)} shards in {DATA_DIR} (workers={download_workers})...")
    downloaded: list[str] = []
    with ThreadPoolExecutor(max_workers=max(1, download_workers)) as pool:
        futures = {pool.submit(download_single_shard, idx): idx for idx in indices}
        for fut in as_completed(futures):
            idx = futures[fut]
            path = fut.result()
            downloaded.append(path)
            print(f"  ready: {_shard_filename(idx)}")
    return downloaded


def build_local_corpus(corpus_path: str) -> tuple[str, str]:
    """
    Build real train (shard_00000.parquet) and val (shard_06542.parquet) Parquet shards
    from real local text/markdown/code files.
    """
    os.makedirs(DATA_DIR, exist_ok=True)
    allowed_exts = {
        ".txt", ".md", ".py", ".rs", ".js", ".ts", ".json", ".toml", ".yaml", ".yml",
        ".c", ".cpp", ".h", ".hpp", ".html", ".css", ".csv", ".tsv", ".sh", ".ps1",
    }

    collected_files: list[str] = []
    if os.path.isfile(corpus_path):
        collected_files.append(corpus_path)
    elif os.path.isdir(corpus_path):
        for root, dirs, files in os.walk(corpus_path):
            dirs[:] = [
                d for d in dirs
                if d not in {".git", "__pycache__", "node_modules", "target", ".venv", "venv", "dist", "build"}
            ]
            for name in sorted(files):
                ext = os.path.splitext(name)[1].lower()
                if ext in allowed_exts or ext == "":
                    collected_files.append(os.path.join(root, name))
    else:
        raise FileNotFoundError(f"Local corpus path not found: {corpus_path}")

    if not collected_files:
        raise ValueError(f"No readable text files found in {corpus_path}")

    docs: list[str] = []
    for path in collected_files:
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as f:
                content = f.read().strip()
        except OSError:
            continue
        if not content:
            continue
        # Split large files into ~2048-char document chunks so BOS packing sees natural document boundaries
        chunk_size = 2048
        if len(content) <= chunk_size:
            docs.append(content)
        else:
            for start in range(0, len(content), chunk_size):
                piece = content[start:start + chunk_size].strip()
                if piece:
                    docs.append(piece)

    if not docs:
        raise ValueError(f"All files in {corpus_path} were empty.")

    # Guarantee at least 2 documents so train and val splits are both non-empty
    if len(docs) == 1:
        text = docs[0]
        mid = max(1, len(text) // 2)
        docs = [text[:mid], text[mid:] if text[mid:] else text[:mid]]

    # Deterministic 90/10 split (at least 1 val doc)
    val_count = max(1, len(docs) // 10)
    val_docs = docs[-val_count:]
    train_docs = docs[:-val_count] if len(docs) > val_count else docs

    train_path = os.path.join(DATA_DIR, _shard_filename(0))
    val_path = os.path.join(DATA_DIR, VAL_FILENAME)

    pq.write_table(pa.table({"text": train_docs}), train_path)
    pq.write_table(pa.table({"text": val_docs}), val_path)
    print(f"Built local corpus Parquet shards: train={len(train_docs)} docs ({train_path}), val={len(val_docs)} docs ({val_path})")
    return train_path, val_path


# ---------------------------------------------------------------------------
# Tokenizer training & wrapper
# ---------------------------------------------------------------------------

def _iter_train_texts(max_chars: int) -> Iterator[str]:
    if not os.path.isdir(DATA_DIR):
        return
    files = sorted(
        f for f in os.listdir(DATA_DIR)
        if f.endswith(".parquet") and f != VAL_FILENAME
    )
    total_chars = 0
    for fname in files:
        fpath = os.path.join(DATA_DIR, fname)
        pf = pq.ParquetFile(fpath)
        for rg_idx in range(pf.num_row_groups):
            table = pf.read_row_group(rg_idx, columns=["text"])
            for text in table.column("text").to_pylist():
                if not text:
                    continue
                remaining = max_chars - total_chars
                if remaining <= 0:
                    return
                if len(text) > remaining:
                    yield text[:remaining]
                    return
                total_chars += len(text)
                yield text


def _train_bpe_python(texts: Iterator[str], num_merges: int) -> dict[bytes, int]:
    """
    Deterministic pure-Python byte-level BPE trainer using incremental pair indexing.
    Produces valid BPE mergeable_ranks compatible with tiktoken.Encoding.
    """
    if re_regex is not None:
        pat = re_regex.compile(SPLIT_PATTERN)
    else:
        pat = re.compile(_FALLBACK_SPLIT_PATTERN, re.IGNORECASE)

    word_counts: Counter[tuple[int, ...]] = Counter()
    for text in texts:
        for match in pat.finditer(text):
            piece_bytes = match.group(0).encode("utf-8")
            if piece_bytes:
                word_counts[tuple(piece_bytes)] += 1

    id_to_bytes: dict[int, bytes] = {i: bytes([i]) for i in range(256)}
    mergeable_ranks: dict[bytes, int] = {bytes([i]): i for i in range(256)}

    if not word_counts or num_merges <= 0:
        return mergeable_ranks

    words: list[list[int]] = [list(w) for w in word_counts.keys()]
    freqs: list[int] = list(word_counts.values())

    pair_counts: dict[tuple[int, int], int] = defaultdict(int)
    pair_words: dict[tuple[int, int], set[int]] = defaultdict(set)

    for w_idx, w in enumerate(words):
        freq = freqs[w_idx]
        for j in range(len(w) - 1):
            pair = (w[j], w[j + 1])
            pair_counts[pair] += freq
            pair_words[pair].add(w_idx)

    for merge_step in range(num_merges):
        if not pair_counts:
            break
        # Find highest-frequency pair; break ties deterministically by lexicographically smallest pair
        best_pair = None
        best_count = 0
        for pair, cnt in pair_counts.items():
            if cnt > best_count or (cnt == best_count and cnt > 0 and (best_pair is None or pair < best_pair)):
                best_count = cnt
                best_pair = pair
        if best_pair is None or best_count <= 0:
            break

        new_id = 256 + merge_step
        merged_bytes = id_to_bytes[best_pair[0]] + id_to_bytes[best_pair[1]]
        id_to_bytes[new_id] = merged_bytes
        mergeable_ranks[merged_bytes] = new_id

        affected_words = list(pair_words.get(best_pair, ()))
        a, b = best_pair
        for w_idx in affected_words:
            w = words[w_idx]
            if len(w) < 2:
                continue
            freq = freqs[w_idx]

            # Subtract old pairs from this word
            for j in range(len(w) - 1):
                old_p = (w[j], w[j + 1])
                pair_counts[old_p] -= freq
                if pair_counts[old_p] <= 0:
                    pair_counts.pop(old_p, None)
                s = pair_words.get(old_p)
                if s is not None:
                    s.discard(w_idx)
                    if not s:
                        pair_words.pop(old_p, None)

            # Merge occurrences of (a, b) -> new_id in w
            new_w: list[int] = []
            i = 0
            n = len(w)
            while i < n:
                if i + 1 < n and w[i] == a and w[i + 1] == b:
                    new_w.append(new_id)
                    i += 2
                else:
                    new_w.append(w[i])
                    i += 1
            words[w_idx] = new_w

            # Add new pairs from updated word
            for j in range(len(new_w) - 1):
                new_p = (new_w[j], new_w[j + 1])
                pair_counts[new_p] += freq
                pair_words[new_p].add(w_idx)

    return mergeable_ranks


def train_tokenizer(vocab_size: int = VOCAB_SIZE, max_chars: int = 2_000_000_000) -> str:
    """
    Train BPE tokenizer on training shards and save tokenizer.json and token_bytes.pt
    to TOKENIZER_DIR.
    """
    os.makedirs(TOKENIZER_DIR, exist_ok=True)
    base_vocab_target = vocab_size - len(SPECIAL_TOKENS)
    if base_vocab_target < 256:
        raise ValueError(f"vocab_size ({vocab_size}) must be >= 256 + {len(SPECIAL_TOKENS)}")

    t0 = time.time()
    mergeable_ranks: dict[bytes, int]

    if rustbpe is not None:
        print(f"Training BPE tokenizer with rustbpe (target vocab={vocab_size}, max_chars={max_chars})...")
        rb_tok = rustbpe.Tokenizer()
        rb_tok.train_from_iterator(
            _iter_train_texts(max_chars=max_chars),
            vocab_size=base_vocab_target,
            pattern=SPLIT_PATTERN,
        )
        raw_ranks = rb_tok.get_mergeable_ranks()
        mergeable_ranks = {bytes(k): int(v) for k, v in raw_ranks}
    else:
        print(f"Training BPE tokenizer in pure Python (target vocab={vocab_size}, max_chars={max_chars})...")
        num_merges = base_vocab_target - 256
        mergeable_ranks = _train_bpe_python(_iter_train_texts(max_chars=max_chars), num_merges=num_merges)

    next_id = len(mergeable_ranks)
    special_tokens_map = {tok: next_id + idx for idx, tok in enumerate(SPECIAL_TOKENS)}
    enc = tiktoken.Encoding(
        name="autoresearch_bpe",
        pat_str=SPLIT_PATTERN,
        mergeable_ranks=mergeable_ranks,
        special_tokens=special_tokens_map,
    )

    # Save tokenizer.json (safe JSON encoding of mergeable_ranks, zero pickle deserialization)
    tok_json_path = os.path.join(TOKENIZER_DIR, "tokenizer.json")
    serialized_tok = {
        "name": "autoresearch_bpe",
        "pat_str": SPLIT_PATTERN,
        "mergeable_ranks_b64": [
            [base64.b64encode(tok_bytes).decode("ascii"), rank]
            for tok_bytes, rank in mergeable_ranks.items()
        ],
        "special_tokens": special_tokens_map,
    }
    with open(tok_json_path, "w", encoding="utf-8") as f:
        json.dump(serialized_tok, f)

    # Build and save token_bytes.pt (0 for special tokens, UTF-8 byte length otherwise)
    actual_vocab_size = enc.n_vocab
    token_bytes = torch.zeros(actual_vocab_size, dtype=torch.int32)
    special_ids = set(special_tokens_map.values())
    for tid in range(actual_vocab_size):
        if tid in special_ids:
            token_bytes[tid] = 0
        else:
            token_bytes[tid] = len(enc.decode_single_token_bytes(tid))

    token_bytes_path = os.path.join(TOKENIZER_DIR, "token_bytes.pt")
    torch.save(token_bytes, token_bytes_path)

    # Sanity roundtrip check
    sample = "Hello AutoResearch! 12345 def train_step(x): return x * 2.0\n"
    encoded = enc.encode(sample, allowed_special="all")
    decoded = enc.decode(encoded)
    if decoded != sample:
        raise ValueError(f"Tokenizer roundtrip mismatch: {decoded!r} != {sample!r}")

    dt = time.time() - t0
    print(f"Tokenizer saved to {TOKENIZER_DIR} (vocab_size={actual_vocab_size}) in {dt:.2f}s")
    return tok_json_path


class Tokenizer:
    """Thin Karpathy-compatible wrapper around tiktoken.Encoding."""

    def __init__(self, enc: tiktoken.Encoding):
        self.enc = enc
        self.bos_token_id = self.enc.encode_single_token(BOS_TOKEN)

    @classmethod
    def from_directory(cls, tokenizer_dir: str = TOKENIZER_DIR) -> "Tokenizer":
        json_path = os.path.join(tokenizer_dir, "tokenizer.json")
        if not os.path.exists(json_path):
            raise FileNotFoundError(
                f"Tokenizer not found at {json_path}. Run `python prepare.py` first."
            )
        with open(json_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        mergeable_ranks = {
            base64.b64decode(b64_tok.encode("ascii")): int(rank)
            for b64_tok, rank in data["mergeable_ranks_b64"]
        }
        enc = tiktoken.Encoding(
            name=str(data.get("name", "autoresearch_bpe")),
            pat_str=str(data.get("pat_str", SPLIT_PATTERN)),
            mergeable_ranks=mergeable_ranks,
            special_tokens={str(k): int(v) for k, v in data["special_tokens"].items()},
        )
        return cls(enc)

    def get_vocab_size(self) -> int:
        return self.enc.n_vocab

    def get_bos_token_id(self) -> int:
        return self.bos_token_id

    def encode(
        self,
        text: str | list[str],
        prepend: int | str | None = None,
        num_threads: int = 8,
    ) -> list[int] | list[list[int]]:
        prepend_id: int | None = None
        if prepend is not None:
            prepend_id = prepend if isinstance(prepend, int) else self.enc.encode_single_token(prepend)

        if isinstance(text, str):
            ids = self.enc.encode_ordinary(text)
            if prepend_id is not None:
                ids.insert(0, prepend_id)
            return ids

        if isinstance(text, list):
            if not text:
                return []
            ids_list = self.enc.encode_ordinary_batch(text, num_threads=num_threads)
            if prepend_id is not None:
                for ids in ids_list:
                    ids.insert(0, prepend_id)
            return ids_list

        raise TypeError(f"Unsupported input type for Tokenizer.encode: {type(text)}")

    def decode(self, ids: list[int]) -> str:
        return self.enc.decode(ids)


def get_token_bytes(device: torch.device | str | None = None) -> torch.Tensor:
    path = os.path.join(TOKENIZER_DIR, "token_bytes.pt")
    if not os.path.exists(path):
        raise FileNotFoundError(f"token_bytes.pt not found at {path}. Run `python prepare.py` first.")
    tb = torch.load(path, map_location="cpu", weights_only=True)
    if device is not None:
        tb = tb.to(device)
    return tb


# ---------------------------------------------------------------------------
# Dataloader (BOS-aligned best-fit packing) & ground-truth evaluation
# ---------------------------------------------------------------------------

def _list_split_shards(split: str) -> list[str]:
    if not os.path.isdir(DATA_DIR):
        raise FileNotFoundError(f"Data directory not found: {DATA_DIR}. Run `python prepare.py` first.")
    all_parquets = sorted(f for f in os.listdir(DATA_DIR) if f.endswith(".parquet"))
    if split == "val":
        val_path = os.path.join(DATA_DIR, VAL_FILENAME)
        if not os.path.exists(val_path):
            raise FileNotFoundError(f"Validation shard not found: {val_path}")
        return [val_path]
    elif split == "train":
        train_paths = [os.path.join(DATA_DIR, f) for f in all_parquets if f != VAL_FILENAME]
        if not train_paths:
            raise FileNotFoundError(f"No training shards found in {DATA_DIR}")
        return train_paths
    else:
        raise ValueError(f"split must be 'train' or 'val', got {split!r}")


def _document_batches(
    split: str,
    tokenizer_batch_size: int = 128,
) -> Iterator[tuple[list[str], int]]:
    """Infinite iterator over batches of document strings plus epoch counter."""
    shard_paths = _list_split_shards(split)
    epoch = 1
    while True:
        for shard_path in shard_paths:
            pf = pq.ParquetFile(shard_path)
            for rg_idx in range(pf.num_row_groups):
                table = pf.read_row_group(rg_idx, columns=["text"])
                texts = [t for t in table.column("text").to_pylist() if t]
                for i in range(0, len(texts), tokenizer_batch_size):
                    yield texts[i:i + tokenizer_batch_size], epoch
        epoch += 1


def make_dataloader(
    tokenizer: Tokenizer,
    B: int,
    T: int,
    split: str,
    buffer_size: int = 1000,
    device: torch.device | str | None = None,
) -> Iterator[tuple[torch.Tensor, torch.Tensor, int]]:
    """
    BOS-aligned best-fit packing dataloader.
    100% token utilization (zero padding): every row starts with BOS (or packed docs),
    searches buffer for longest doc fitting remaining space, and crops shortest doc if none fits.
    Yields (inputs, targets, epoch) of shapes ((B, T), (B, T), int).
    """
    if device is None:
        device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    else:
        device = torch.device(device)

    use_cuda = device.type == "cuda"
    row_capacity = T + 1
    bos_id = tokenizer.get_bos_token_id()

    doc_iter = _document_batches(split=split)
    doc_buffer: list[list[int]] = []
    current_epoch = 1

    def _refill_buffer() -> None:
        nonlocal current_epoch
        while len(doc_buffer) < buffer_size:
            batch_texts, ep = next(doc_iter)
            current_epoch = ep
            encoded_batch = tokenizer.encode(batch_texts, prepend=bos_id)
            doc_buffer.extend(encoded_batch)

    while True:
        cpu_batch = torch.empty((B, row_capacity), dtype=torch.long, pin_memory=use_cuda)
        for row_idx in range(B):
            pos = 0
            while pos < row_capacity:
                _refill_buffer()
                remaining = row_capacity - pos

                # Best-fit: longest document that fits completely in remaining space
                best_idx = -1
                best_len = -1
                shortest_idx = 0
                shortest_len = len(doc_buffer[0])

                for idx, doc in enumerate(doc_buffer):
                    dlen = len(doc)
                    if dlen < shortest_len:
                        shortest_len = dlen
                        shortest_idx = idx
                    if dlen <= remaining and dlen > best_len:
                        best_len = dlen
                        best_idx = idx
                        if dlen == remaining:
                            break

                if best_idx != -1:
                    doc = doc_buffer.pop(best_idx)
                    dlen = len(doc)
                    cpu_batch[row_idx, pos:pos + dlen] = torch.tensor(doc, dtype=torch.long)
                    pos += dlen
                else:
                    # No document fits whole: crop the shortest document to fill remaining space
                    doc = doc_buffer.pop(shortest_idx)
                    cpu_batch[row_idx, pos:row_capacity] = torch.tensor(doc[:remaining], dtype=torch.long)
                    pos = row_capacity

        if use_cuda:
            gpu_batch = cpu_batch.to(device, non_blocking=True)
            inputs = gpu_batch[:, :-1].contiguous()
            targets = gpu_batch[:, 1:].contiguous()
        else:
            inputs = cpu_batch[:, :-1].contiguous()
            targets = cpu_batch[:, 1:].contiguous()

        yield inputs, targets, current_epoch


@torch.no_grad()
def evaluate_bpb(model: torch.nn.Module, tokenizer: Tokenizer, batch_size: int) -> float:
    """
    Immutable ground-truth validation metric: bits-per-byte (BPB).
    Computes total_nats / (ln(2) * total_bytes), excluding 0-byte special tokens.
    """
    model.eval()
    device = next(model.parameters()).device
    token_bytes = get_token_bytes(device=device)
    val_loader = make_dataloader(tokenizer, batch_size, MAX_SEQ_LEN, "val", device=device)

    tokens_per_step = batch_size * MAX_SEQ_LEN
    steps = max(1, EVAL_TOKENS // tokens_per_step)

    total_nats = 0.0
    total_bytes = 0

    use_amp = device.type == "cuda"
    amp_dtype = torch.bfloat16 if (use_amp and torch.cuda.is_bf16_supported()) else torch.float16

    for _ in range(steps):
        x, y, _ = next(val_loader)
        with torch.amp.autocast(device_type=device.type, dtype=amp_dtype, enabled=use_amp):
            logits = model(x)
            loss_flat = F.cross_entropy(
                logits.view(-1, logits.size(-1)).float(),
                y.view(-1),
                reduction="none",
            )
        num_bytes = token_bytes[y.view(-1)]
        valid_mask = num_bytes > 0
        total_nats += (loss_flat * valid_mask).sum().item()
        total_bytes += int(num_bytes.sum().item())

    if total_bytes == 0:
        raise RuntimeError("evaluate_bpb encountered 0 valid target bytes.")

    return total_nats / (math.log(2.0) * total_bytes)


# ---------------------------------------------------------------------------
# CLI entrypoint
# ---------------------------------------------------------------------------

def main() -> None:
    parser = argparse.ArgumentParser(description="Prepare AutoResearch data shards and BPE tokenizer.")
    parser.add_argument("--num-shards", type=int, default=10, help="Number of training shards to download (default: 10)")
    parser.add_argument("--vocab-size", type=int, default=VOCAB_SIZE, help=f"BPE vocabulary size (default: {VOCAB_SIZE})")
    parser.add_argument("--max-chars", type=int, default=2_000_000_000, help="Max training characters for tokenizer training")
    parser.add_argument("--local-corpus", type=str, default=None, help="Build shards from a local file or directory instead of downloading")
    parser.add_argument("--download-workers", type=int, default=8, help="Parallel download threads (default: 8)")
    args = parser.parse_args()

    print(f"AutoResearch prepare.py | profile={HARDWARE_PROFILE} | free_vram={FREE_VRAM_GB:.2f}GB | MAX_SEQ_LEN={MAX_SEQ_LEN} | TIME_BUDGET={TIME_BUDGET}s | EVAL_TOKENS={EVAL_TOKENS}")
    print(f"Cache directory: {CACHE_DIR}")

    if args.local_corpus:
        build_local_corpus(args.local_corpus)
    else:
        download_data(num_shards=args.num_shards, download_workers=args.download_workers)

    train_tokenizer(vocab_size=args.vocab_size, max_chars=args.max_chars)


if __name__ == "__main__":
    main()
