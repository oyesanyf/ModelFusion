"""
AutoResearch pretraining script. Single-file, agent-mutable.
Implements the complete Karpathy GPT architecture (RMSNorm, RoPE, QK-norm,
ResFormer gated value embeddings, alternating SSSL sliding-window attention,
ReLU^2 MLP, logit softcapping) and MuonAdamW optimizer (Polar Express 5-step
orthogonalization + NorMuon variance reduction + cautious weight decay).

Usage:
    python train.py
"""

from __future__ import annotations

import ctypes
from dataclasses import dataclass
import math
import os
import sys
import time

os.environ.setdefault("PYTORCH_ALLOC_CONF", "expandable_segments:True")
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")

import torch
import torch.nn as nn
import torch.nn.functional as F

from prepare import (
    FREE_VRAM_GB,
    HARDWARE_PROFILE,
    MAX_SEQ_LEN,
    TIME_BUDGET,
    Tokenizer,
    evaluate_bpb,
    make_dataloader,
)


# ---------------------------------------------------------------------------
# Hardware & Attention Backend Detection
# ---------------------------------------------------------------------------

def _init_attention_backend() -> tuple[object | None, str]:
    """Use FlashAttention-3 on SM >= 8.0 when available, else exact SDPA fallback."""
    if not torch.cuda.is_available():
        return None, "sdpa-cpu"
    cc = torch.cuda.get_device_capability(0)
    if cc >= (8, 0):
        try:
            import kernels
            repo = "varunneal/flash-attention-3" if cc == (9, 0) else "kernels-community/flash-attn3"
            fa3 = kernels.get_kernel(repo)
            if hasattr(fa3, "flash_attn_func"):
                return fa3, f"fa3({repo})"
        except Exception:
            pass
    return None, f"sdpa-cuda(sm_{cc[0]}{cc[1]})"


FA3_KERNEL, ATTN_BACKEND_NAME = _init_attention_backend()


def _can_torch_compile(device: torch.device) -> bool:
    """Enable torch.compile only when CUDA and Triton are both available."""
    if device.type != "cuda":
        return False
    try:
        import triton  # noqa: F401
        return True
    except Exception:
        return False


def _get_peak_flops(device: torch.device) -> float:
    if device.type != "cuda":
        return 0.0
    name = torch.cuda.get_device_name(0).lower()
    if "h100" in name:
        return 989.5e12
    if "h200" in name:
        return 989.5e12
    if "a100" in name:
        return 312.0e12
    if "4090" in name:
        return 165.2e12
    if "3090" in name:
        return 71.0e12
    if "rtx 4000" in name or "quadro rtx 4000" in name:
        return 28.5e12
    if "l40" in name:
        return 181.0e12
    if "t4" in name:
        return 65.0e12
    return 28.5e12


def _get_process_rss_mb() -> float:
    """Fallback host RAM RSS measurement in MB (used on CPU)."""
    if sys.platform == "win32":
        class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
            _fields_ = [
                ("cb", ctypes.c_ulong),
                ("PageFaultCount", ctypes.c_ulong),
                ("PeakWorkingSetSize", ctypes.c_size_t),
                ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t),
                ("PeakPagefileUsage", ctypes.c_size_t),
            ]
        counters = PROCESS_MEMORY_COUNTERS()
        counters.cb = ctypes.sizeof(PROCESS_MEMORY_COUNTERS)
        h_proc = ctypes.windll.kernel32.GetCurrentProcess()
        if ctypes.windll.psapi.GetProcessMemoryInfo(h_proc, ctypes.byref(counters), counters.cb):
            return counters.PeakWorkingSetSize / (1024.0 * 1024.0)
        return 0.0
    try:
        import resource
        # ru_maxrss is KiB on Linux, bytes on macOS
        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return rss / (1024.0 * 1024.0) if sys.platform == "darwin" else rss / 1024.0
    except Exception:
        return 0.0


# ---------------------------------------------------------------------------
# GPT Model Architecture
# ---------------------------------------------------------------------------

@dataclass
class GPTConfig:
    sequence_len: int = 2048
    vocab_size: int = 8192
    n_layer: int = 8
    n_head: int = 4
    n_kv_head: int = 4
    n_embd: int = 512
    window_pattern: str = "SSSL"


def norm(x: torch.Tensor) -> torch.Tensor:
    """Parameter-free RMSNorm."""
    if hasattr(F, "rms_norm"):
        return F.rms_norm(x, (x.size(-1),))
    x_f = x.float()
    return (x_f * torch.rsqrt(x_f.pow(2).mean(dim=-1, keepdim=True) + 1e-6)).to(x.dtype)


def has_ve(layer_idx: int, n_layer: int) -> bool:
    """ResFormer gated value embeddings on alternating layers, always including final layer."""
    return layer_idx % 2 == (n_layer - 1) % 2


def apply_rotary_emb(x: torch.Tensor, cos: torch.Tensor, sin: torch.Tensor) -> torch.Tensor:
    """Apply RoPE to (B, T, H, D) tensor."""
    d = x.shape[-1] // 2
    x1, x2 = x[..., :d], x[..., d:]
    y1 = x1 * cos + x2 * sin
    y2 = x1 * (-sin) + x2 * cos
    return torch.cat((y1, y2), dim=-1)


class CausalSelfAttention(nn.Module):
    def __init__(self, config: GPTConfig, layer_idx: int):
        super().__init__()
        self.layer_idx = layer_idx
        self.n_head = config.n_head
        self.n_kv_head = config.n_kv_head
        self.n_embd = config.n_embd
        self.head_dim = config.n_embd // config.n_head
        if config.n_embd % config.n_head != 0:
            raise ValueError("n_embd must be divisible by n_head")
        if config.n_kv_head > config.n_head or config.n_head % config.n_kv_head != 0:
            raise ValueError("n_kv_head must divide n_head and satisfy n_kv_head <= n_head")

        self.c_q = nn.Linear(self.n_embd, self.n_head * self.head_dim, bias=False)
        self.c_k = nn.Linear(self.n_embd, self.n_kv_head * self.head_dim, bias=False)
        self.c_v = nn.Linear(self.n_embd, self.n_kv_head * self.head_dim, bias=False)
        self.c_proj = nn.Linear(self.n_embd, self.n_embd, bias=False)

        self.ve_gate_channels = min(32, self.n_embd)
        self.ve_gate = (
            nn.Linear(self.ve_gate_channels, self.n_kv_head, bias=False)
            if has_ve(layer_idx, config.n_layer)
            else None
        )

    def forward(
        self,
        x: torch.Tensor,
        ve: torch.Tensor | None,
        cos_sin: tuple[torch.Tensor, torch.Tensor],
        window_size: tuple[int, int],
    ) -> torch.Tensor:
        B, T, _ = x.size()
        q = self.c_q(x).view(B, T, self.n_head, self.head_dim)
        k = self.c_k(x).view(B, T, self.n_kv_head, self.head_dim)
        v = self.c_v(x).view(B, T, self.n_kv_head, self.head_dim)

        if ve is not None and self.ve_gate is not None:
            ve = ve.view(B, T, self.n_kv_head, self.head_dim)
            gate = 2.0 * torch.sigmoid(self.ve_gate(x[..., :self.ve_gate_channels]))
            v = v + gate.unsqueeze(-1) * ve

        cos, sin = cos_sin
        q = norm(apply_rotary_emb(q, cos, sin))
        k = norm(apply_rotary_emb(k, cos, sin))

        if FA3_KERNEL is not None:
            y = FA3_KERNEL.flash_attn_func(q, k, v, causal=True, window_size=window_size)
        else:
            q_t = q.transpose(1, 2)  # (B, H, T, D)
            k_t = k.transpose(1, 2)
            v_t = v.transpose(1, 2)
            if self.n_kv_head != self.n_head:
                repeat_factor = self.n_head // self.n_kv_head
                k_t = k_t.repeat_interleave(repeat_factor, dim=1)
                v_t = v_t.repeat_interleave(repeat_factor, dim=1)

            win = window_size[0]
            if win <= 0 or win >= T:
                y_t = F.scaled_dot_product_attention(q_t, k_t, v_t, is_causal=True)
            else:
                idx = torch.arange(T, device=x.device)
                q_idx = idx[:, None]
                k_idx = idx[None, :]
                attn_mask = (q_idx >= k_idx) & ((q_idx - k_idx) < win)
                y_t = F.scaled_dot_product_attention(q_t, k_t, v_t, attn_mask=attn_mask)
            y = y_t.transpose(1, 2)

        y = y.contiguous().view(B, T, self.n_embd)
        return self.c_proj(y)


class MLP(nn.Module):
    def __init__(self, config: GPTConfig):
        super().__init__()
        self.c_fc = nn.Linear(config.n_embd, 4 * config.n_embd, bias=False)
        self.c_proj = nn.Linear(4 * config.n_embd, config.n_embd, bias=False)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.c_proj(F.relu(self.c_fc(x)).square())


class Block(nn.Module):
    def __init__(self, config: GPTConfig, layer_idx: int):
        super().__init__()
        self.attn = CausalSelfAttention(config, layer_idx)
        self.mlp = MLP(config)

    def forward(
        self,
        x: torch.Tensor,
        ve: torch.Tensor | None,
        cos_sin: tuple[torch.Tensor, torch.Tensor],
        window_size: tuple[int, int],
    ) -> torch.Tensor:
        x = x + self.attn(norm(x), ve, cos_sin, window_size)
        x = x + self.mlp(norm(x))
        return x


class GPT(nn.Module):
    def __init__(self, config: GPTConfig, pad_vocab_size_to: int = 64):
        super().__init__()
        self.config = config
        self.window_sizes = self._compute_window_sizes(config)

        padded_vocab = ((config.vocab_size + pad_vocab_size_to - 1) // pad_vocab_size_to) * pad_vocab_size_to
        kv_dim = config.n_kv_head * (config.n_embd // config.n_head)

        self.transformer = nn.ModuleDict({
            "wte": nn.Embedding(padded_vocab, config.n_embd),
            "h": nn.ModuleList([Block(config, i) for i in range(config.n_layer)]),
        })
        self.lm_head = nn.Linear(config.n_embd, padded_vocab, bias=False)
        self.resid_lambdas = nn.Parameter(torch.ones(config.n_layer))
        self.x0_lambdas = nn.Parameter(torch.full((config.n_layer,), 0.1))
        self.value_embeds = nn.ModuleDict({
            str(i): nn.Embedding(padded_vocab, kv_dim)
            for i in range(config.n_layer)
            if has_ve(i, config.n_layer)
        })

        head_dim = config.n_embd // config.n_head
        self.rotary_seq_len = config.sequence_len * 2
        cos, sin = self._precompute_rotary_embeddings(self.rotary_seq_len, head_dim)
        self.register_buffer("cos", cos, persistent=False)
        self.register_buffer("sin", sin, persistent=False)

    @staticmethod
    def _compute_window_sizes(config: GPTConfig) -> list[tuple[int, int]]:
        pattern = config.window_pattern.upper()
        if not all(c in "SL" for c in pattern):
            raise ValueError(f"Invalid window_pattern: {pattern}")
        long_w = config.sequence_len
        short_w = max(1, long_w // 2)
        char_map = {"L": (long_w, 0), "S": (short_w, 0)}
        sizes = [char_map[pattern[i % len(pattern)]] for i in range(config.n_layer)]
        sizes[-1] = (long_w, 0)
        return sizes

    @staticmethod
    def _precompute_rotary_embeddings(
        seq_len: int,
        head_dim: int,
        base: float = 10000.0,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        channel_range = torch.arange(0, head_dim, 2, dtype=torch.float32)
        inv_freq = 1.0 / (base ** (channel_range / head_dim))
        t = torch.arange(seq_len, dtype=torch.float32)
        freqs = torch.outer(t, inv_freq)
        cos = freqs.cos()[None, :, None, :]  # (1, T, 1, D/2)
        sin = freqs.sin()[None, :, None, :]
        return cos, sin

    @torch.no_grad()
    def init_weights(self) -> None:
        nn.init.normal_(self.transformer.wte.weight, mean=0.0, std=1.0)
        nn.init.normal_(self.lm_head.weight, mean=0.0, std=0.001)

        s = (3.0 ** 0.5) * (self.config.n_embd ** -0.5)
        for block in self.transformer.h:
            nn.init.uniform_(block.attn.c_q.weight, -s, s)
            nn.init.uniform_(block.attn.c_k.weight, -s, s)
            nn.init.uniform_(block.attn.c_v.weight, -s, s)
            nn.init.zeros_(block.attn.c_proj.weight)
            if block.attn.ve_gate is not None:
                nn.init.zeros_(block.attn.ve_gate.weight)
            nn.init.uniform_(block.mlp.c_fc.weight, -s, s)
            nn.init.zeros_(block.mlp.c_proj.weight)

        for ve in self.value_embeds.values():
            nn.init.uniform_(ve.weight, -s, s)

        self.resid_lambdas.fill_(1.0)
        self.x0_lambdas.fill_(0.1)

    def estimate_flops(self) -> int:
        nparams = sum(p.numel() for p in self.parameters())
        value_embeds_numel = sum(ve.weight.numel() for ve in self.value_embeds.values())
        nparams_exclude = (
            self.transformer.wte.weight.numel()
            + value_embeds_numel
            + self.resid_lambdas.numel()
            + self.x0_lambdas.numel()
        )
        h = self.config.n_head
        q = self.config.n_embd // self.config.n_head
        t = self.config.sequence_len
        attn_flops = sum(12 * h * q * min(w[0], t) for w in self.window_sizes)
        return 6 * (nparams - nparams_exclude) + attn_flops

    def setup_optimizer(
        self,
        unembedding_lr: float = 0.004,
        embedding_lr: float = 0.2,
        matrix_lr: float = 0.02,
        weight_decay: float = 0.0,
        adam_betas: tuple[float, float] = (0.8, 0.95),
        scalar_lr: float = 0.5,
    ) -> "MuonAdamW":
        model_dim = self.config.n_embd
        dmodel_lr_scale = (model_dim / 768.0) ** -0.5

        matrix_params = [p for p in self.transformer.h.parameters() if p.ndim == 2]
        other_h_params = [p for p in self.transformer.h.parameters() if p.ndim != 2]
        value_embeds_params = list(self.value_embeds.parameters())
        embedding_params = list(self.transformer.wte.parameters())
        lm_head_params = list(self.lm_head.parameters())

        param_groups: list[dict] = [
            {
                "kind": "adamw",
                "params": lm_head_params,
                "lr": unembedding_lr * dmodel_lr_scale,
                "betas": adam_betas,
                "eps": 1e-10,
                "weight_decay": 0.0,
            },
            {
                "kind": "adamw",
                "params": embedding_params,
                "lr": embedding_lr * dmodel_lr_scale,
                "betas": adam_betas,
                "eps": 1e-10,
                "weight_decay": 0.0,
            },
            {
                "kind": "adamw",
                "params": [self.resid_lambdas],
                "lr": scalar_lr * 0.01,
                "betas": adam_betas,
                "eps": 1e-10,
                "weight_decay": 0.0,
            },
            {
                "kind": "adamw",
                "params": [self.x0_lambdas],
                "lr": scalar_lr,
                "betas": (0.96, 0.95),
                "eps": 1e-10,
                "weight_decay": 0.0,
            },
        ]
        if value_embeds_params:
            param_groups.append({
                "kind": "adamw",
                "params": value_embeds_params,
                "lr": embedding_lr * dmodel_lr_scale,
                "betas": adam_betas,
                "eps": 1e-10,
                "weight_decay": 0.0,
            })
        if other_h_params:
            param_groups.append({
                "kind": "adamw",
                "params": other_h_params,
                "lr": scalar_lr,
                "betas": adam_betas,
                "eps": 1e-10,
                "weight_decay": 0.0,
            })

        # Group Muon 2D matrix parameters by exact shape
        by_shape: dict[tuple[int, int], list[torch.Tensor]] = {}
        for p in matrix_params:
            by_shape.setdefault(tuple(p.shape), []).append(p)
        for shape in sorted(by_shape.keys()):
            group_params = by_shape[shape]
            param_groups.append({
                "kind": "muon",
                "params": group_params,
                "lr": matrix_lr,
                "momentum": 0.95,
                "ns_steps": 5,
                "beta2": 0.95,
                "weight_decay": weight_decay,
            })

        optimizer = MuonAdamW(param_groups)
        for group in optimizer.param_groups:
            group["initial_lr"] = group["lr"]
        return optimizer

    def forward(self, idx: torch.Tensor, targets: torch.Tensor | None = None) -> torch.Tensor:
        _, T = idx.size()
        if T > self.rotary_seq_len:
            raise ValueError(f"Sequence length {T} exceeds rotary cache {self.rotary_seq_len}")

        x = self.transformer.wte(idx)
        x = norm(x)
        x0 = x

        cos = self.cos[:, :T].to(dtype=x.dtype)
        sin = self.sin[:, :T].to(dtype=x.dtype)
        cos_sin = (cos, sin)

        for i, block in enumerate(self.transformer.h):
            x = self.resid_lambdas[i] * x + self.x0_lambdas[i] * x0
            ve = self.value_embeds[str(i)](idx) if str(i) in self.value_embeds else None
            x = block(x, ve, cos_sin, self.window_sizes[i])

        x = norm(x)
        softcap = 15.0
        logits = self.lm_head(x)[..., :self.config.vocab_size]
        logits = softcap * torch.tanh(logits.float() / softcap)

        if targets is None:
            return logits
        return F.cross_entropy(logits.view(-1, logits.size(-1)), targets.view(-1), ignore_index=-1)


# ---------------------------------------------------------------------------
# MuonAdamW Optimizer (Polar Express + NorMuon + Cautious Weight Decay)
# ---------------------------------------------------------------------------

POLAR_EXPRESS_COEFFS = [
    (8.156554524902461, -22.48329292557795, 15.878769915207462),
    (4.042929935166739, -2.808917465908714, 0.5000178451051316),
    (3.8916678022926607, -2.772484153217685, 0.5060648178503393),
    (3.285753657755655, -2.3681294933425376, 0.46449024233003106),
    (2.3465413258596377, -1.7097828382687081, 0.42323551169305323),
]


def _polar_express(grad: torch.Tensor, ns_steps: int = 5) -> torch.Tensor:
    """5-step Polar Express Newton-Schulz orthogonalization."""
    compute_dtype = torch.bfloat16 if (grad.is_cuda and torch.cuda.is_bf16_supported()) else torch.float32
    X = grad.to(dtype=compute_dtype)
    transposed = X.size(-2) > X.size(-1)
    if transposed:
        X = X.mT

    X = X / (X.norm(dim=(-2, -1), keepdim=True) * 1.02 + 1e-6)
    for a, b, c in POLAR_EXPRESS_COEFFS[:ns_steps]:
        A = X @ X.mT
        B = b * A + c * (A @ A)
        X = a * X + B @ X

    if transposed:
        X = X.mT
    return X


class MuonAdamW(torch.optim.Optimizer):
    """Combined AdamW (embeddings, scalars, heads) + NorMuon/Polar-Express (2D matrices)."""

    def __init__(self, param_groups: list[dict]):
        super().__init__(param_groups, defaults={})

    @torch.no_grad()
    def step(self, closure=None):
        loss = None
        if closure is not None:
            with torch.enable_grad():
                loss = closure()

        for group in self.param_groups:
            kind = group["kind"]
            if kind == "adamw":
                self._step_adamw(group)
            elif kind == "muon":
                self._step_muon(group)
            else:
                raise ValueError(f"Unknown param group kind: {kind!r}")
        return loss

    def _step_adamw(self, group: dict) -> None:
        lr = group["lr"]
        beta1, beta2 = group["betas"]
        eps = group["eps"]
        wd = group["weight_decay"]

        for p in group["params"]:
            if p.grad is None:
                continue
            grad = p.grad
            state = self.state[p]
            if not state:
                state["step"] = 0
                state["exp_avg"] = torch.zeros_like(p)
                state["exp_avg_sq"] = torch.zeros_like(p)

            state["step"] += 1
            t = state["step"]
            exp_avg = state["exp_avg"]
            exp_avg_sq = state["exp_avg_sq"]

            exp_avg.lerp_(grad, 1.0 - beta1)
            exp_avg_sq.lerp_(grad.square(), 1.0 - beta2)

            bias1 = 1.0 - (beta1 ** t)
            bias2 = 1.0 - (beta2 ** t)
            denom = (exp_avg_sq / bias2).sqrt() + eps
            step_size = lr / bias1

            if wd != 0.0:
                p.mul_(1.0 - lr * wd)
            p.addcdiv_(exp_avg, denom, value=-step_size)

    def _step_muon(self, group: dict) -> None:
        params = [p for p in group["params"] if p.grad is not None]
        if not params:
            return

        lr = group["lr"]
        momentum = group["momentum"]
        ns_steps = group.get("ns_steps", 5)
        beta2 = group.get("beta2", 0.95)
        wd = group.get("weight_decay", 0.0)

        # Initialize state per tensor and stack same-shape gradients for batched orthogonalization
        bufs: list[torch.Tensor] = []
        second_moments: list[torch.Tensor] = []
        rows, cols = params[0].shape
        red_dim = -1 if rows >= cols else -2
        v_shape = (rows, 1) if red_dim == -1 else (1, cols)

        for p in params:
            state = self.state[p]
            if not state:
                state["momentum_buffer"] = torch.zeros_like(p)
                state["second_moment"] = torch.zeros(v_shape, dtype=torch.float32, device=p.device)
            buf = state["momentum_buffer"]
            buf.lerp_(p.grad, 1.0 - momentum)
            # Nesterov momentum
            g = p.grad.lerp(buf, momentum)
            bufs.append(g)
            second_moments.append(state["second_moment"])

        stacked_g = torch.stack(bufs, dim=0)  # (N, rows, cols)
        orth_g = _polar_express(stacked_g, ns_steps=ns_steps)

        aspect_scale = max(1.0, rows / cols) ** 0.5
        for p, g_orth, sm in zip(params, orth_g.unbind(dim=0), second_moments):
            # NorMuon variance reduction preserving update RMS
            g_f = g_orth.float()
            v_mean = g_f.square().mean(dim=red_dim, keepdim=True)
            norm_before = g_f.norm()
            sm.lerp_(v_mean, 1.0 - beta2)
            step_size = torch.rsqrt(sm.clamp_min(1e-10))
            scaled = g_f * step_size
            norm_after = scaled.norm()
            v_norm = scaled * (norm_before / (norm_after + 1e-10))
            update = v_norm.to(dtype=p.dtype)

            # Cautious weight decay
            if wd != 0.0:
                mask = (update * p) >= 0
                p.add_(p * mask, alpha=-(lr * wd))

            p.add_(update, alpha=-(lr * aspect_scale))


# ---------------------------------------------------------------------------
# Baseline Hyperparameters (Auto-scaled by hardware profile; editable by agent)
# ---------------------------------------------------------------------------

def _default_hyperparams() -> dict:
    if HARDWARE_PROFILE == "h100" or FREE_VRAM_GB >= 40.0:
        return {
            "DEPTH": 8,
            "ASPECT_RATIO": 64,
            "HEAD_DIM": 128,
            "DEVICE_BATCH_SIZE": 128,
            "TOTAL_BATCH_SIZE": 2 ** 19,
        }
    if HARDWARE_PROFILE == "rtx8gb" and torch.cuda.is_available():
        return {
            "DEPTH": 4,
            "ASPECT_RATIO": 64,
            "HEAD_DIM": 64,
            "DEVICE_BATCH_SIZE": 4,
            "TOTAL_BATCH_SIZE": 2 ** 14,
        }
    return {
        "DEPTH": 2,
        "ASPECT_RATIO": 64,
        "HEAD_DIM": 64,
        "DEVICE_BATCH_SIZE": 2,
        "TOTAL_BATCH_SIZE": 2 ** 11,
    }


_hp = _default_hyperparams()

ASPECT_RATIO = _hp["ASPECT_RATIO"]
HEAD_DIM = _hp["HEAD_DIM"]
WINDOW_PATTERN = "SSSL"

TOTAL_BATCH_SIZE = _hp["TOTAL_BATCH_SIZE"]
EMBEDDING_LR = 0.6
UNEMBEDDING_LR = 0.004
MATRIX_LR = 0.04
SCALAR_LR = 0.5
WEIGHT_DECAY = 0.2
ADAM_BETAS = (0.8, 0.95)
WARMUP_RATIO = 0.0
WARMDOWN_RATIO = 0.5
FINAL_LR_FRAC = 0.0

DEPTH = _hp["DEPTH"]
DEVICE_BATCH_SIZE = _hp["DEVICE_BATCH_SIZE"]


def get_lr_multiplier(progress: float) -> float:
    if WARMUP_RATIO > 0.0 and progress < WARMUP_RATIO:
        return progress / WARMUP_RATIO
    if progress < 1.0 - WARMDOWN_RATIO:
        return 1.0
    cooldown = (1.0 - progress) / max(WARMDOWN_RATIO, 1e-8)
    return cooldown * 1.0 + (1.0 - cooldown) * FINAL_LR_FRAC


def get_muon_momentum(step: int) -> float:
    frac = min(step / 300.0, 1.0)
    return (1.0 - frac) * 0.85 + frac * 0.95


def get_weight_decay(progress: float) -> float:
    return WEIGHT_DECAY * max(0.0, 1.0 - progress)


# ---------------------------------------------------------------------------
# Training Entrypoint
# ---------------------------------------------------------------------------

def main() -> None:
    t_start = time.time()
    torch.manual_seed(42)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    if device.type == "cuda":
        torch.cuda.manual_seed(42)
        torch.set_float32_matmul_precision("high")
        torch.cuda.reset_peak_memory_stats()

    tokenizer = Tokenizer.from_directory()
    vocab_size = tokenizer.get_vocab_size()

    base_dim = DEPTH * ASPECT_RATIO
    model_dim = ((base_dim + HEAD_DIM - 1) // HEAD_DIM) * HEAD_DIM
    n_head = max(1, model_dim // HEAD_DIM)

    config = GPTConfig(
        sequence_len=MAX_SEQ_LEN,
        vocab_size=vocab_size,
        n_layer=DEPTH,
        n_head=n_head,
        n_kv_head=n_head,
        n_embd=model_dim,
        window_pattern=WINDOW_PATTERN,
    )

    model = GPT(config).to(device)
    model.init_weights()

    num_params = sum(p.numel() for p in model.parameters())
    num_flops_per_token = model.estimate_flops()

    tokens_per_fwdbwd = DEVICE_BATCH_SIZE * MAX_SEQ_LEN
    grad_accum_steps = max(1, TOTAL_BATCH_SIZE // tokens_per_fwdbwd)
    effective_batch_tokens = tokens_per_fwdbwd * grad_accum_steps

    optimizer = model.setup_optimizer(
        unembedding_lr=UNEMBEDDING_LR,
        embedding_lr=EMBEDDING_LR,
        matrix_lr=MATRIX_LR,
        weight_decay=WEIGHT_DECAY,
        adam_betas=ADAM_BETAS,
        scalar_lr=SCALAR_LR,
    )

    compiled_model: nn.Module = model
    if _can_torch_compile(device):
        try:
            compiled_model = torch.compile(model, dynamic=False, fullgraph=True)
        except Exception:
            compiled_model = model

    use_amp = device.type == "cuda"
    amp_dtype = torch.bfloat16 if (use_amp and torch.cuda.is_bf16_supported()) else torch.float16
    peak_flops = _get_peak_flops(device)

    print(
        f"AutoResearch train.py | profile={HARDWARE_PROFILE} | device={device} | "
        f"attn={ATTN_BACKEND_NAME} | amp={amp_dtype if use_amp else 'fp32'} | "
        f"depth={DEPTH} | d_model={model_dim} | params={num_params / 1e6:.2f}M | "
        f"seq_len={MAX_SEQ_LEN} | batch={DEVICE_BATCH_SIZE}x{grad_accum_steps} "
        f"({effective_batch_tokens} tok/step) | budget={TIME_BUDGET}s",
        flush=True,
    )

    train_loader = make_dataloader(tokenizer, DEVICE_BATCH_SIZE, MAX_SEQ_LEN, "train", device=device)

    warmup_steps = 10 if TIME_BUDGET >= 60 else 1
    total_training_time = 0.0
    step = 0
    smooth_train_loss = 0.0
    ema_beta = 0.9

    while True:
        if device.type == "cuda":
            torch.cuda.synchronize()
        t0 = time.time()

        optimizer.zero_grad(set_to_none=True)
        accum_loss = 0.0
        for _ in range(grad_accum_steps):
            x, y, _ = next(train_loader)
            with torch.amp.autocast(device_type=device.type, dtype=amp_dtype, enabled=use_amp):
                loss = compiled_model(x, y)
            loss_scaled = loss / grad_accum_steps
            loss_scaled.backward()
            accum_loss += float(loss.detach().item()) / grad_accum_steps

        if math.isnan(accum_loss) or accum_loss > 100.0:
            print(f"FAIL: divergent training loss ({accum_loss}) at step {step}", file=sys.stderr, flush=True)
            sys.exit(1)

        progress = min(total_training_time / max(TIME_BUDGET, 1e-6), 1.0)
        lrm = get_lr_multiplier(progress)
        muon_mom = get_muon_momentum(step)
        muon_wd = get_weight_decay(progress)

        for group in optimizer.param_groups:
            group["lr"] = group["initial_lr"] * lrm
            if group["kind"] == "muon":
                group["momentum"] = muon_mom
                group["weight_decay"] = muon_wd

        optimizer.step()

        if device.type == "cuda":
            torch.cuda.synchronize()
        t1 = time.time()
        dt = t1 - t0

        if step >= warmup_steps:
            total_training_time += dt

        smooth_train_loss = ema_beta * smooth_train_loss + (1.0 - ema_beta) * accum_loss
        debiased_loss = smooth_train_loss / (1.0 - (ema_beta ** (step + 1)))
        tok_per_sec = effective_batch_tokens / max(dt, 1e-6)
        rem_s = max(0.0, TIME_BUDGET - total_training_time)

        print(
            f"step {step:05d} | loss: {debiased_loss:.4f} | lrm: {lrm:.3f} | "
            f"dt: {dt * 1000:.1f}ms | tok/s: {tok_per_sec:.0f} | rem: {rem_s:.1f}s",
            flush=True,
        )

        step += 1
        if step > warmup_steps and total_training_time >= TIME_BUDGET:
            break

    # Final ground-truth evaluation
    val_bpb = evaluate_bpb(model, tokenizer, DEVICE_BATCH_SIZE)

    total_seconds = time.time() - t_start
    if device.type == "cuda":
        peak_vram_mb = torch.cuda.max_memory_allocated() / (1024.0 * 1024.0)
    else:
        peak_vram_mb = _get_process_rss_mb()

    total_tokens = step * effective_batch_tokens
    if total_training_time > 0 and peak_flops > 0:
        steady_steps = max(1, step - warmup_steps)
        steady_tokens = steady_steps * effective_batch_tokens
        achieved_flops = num_flops_per_token * steady_tokens / total_training_time
        mfu_percent = 100.0 * achieved_flops / peak_flops
    else:
        mfu_percent = 0.0

    print("---")
    print(f"val_bpb:          {val_bpb:.6f}")
    print(f"training_seconds: {total_training_time:.1f}")
    print(f"total_seconds:    {total_seconds:.1f}")
    print(f"peak_vram_mb:     {peak_vram_mb:.1f}")
    print(f"mfu_percent:      {mfu_percent:.2f}")
    print(f"total_tokens_M:   {total_tokens / 1e6:.1f}")
    print(f"num_steps:        {step}")
    print(f"num_params_M:     {num_params / 1e6:.1f}")
    print(f"depth:            {DEPTH}")


if __name__ == "__main__":
    main()
