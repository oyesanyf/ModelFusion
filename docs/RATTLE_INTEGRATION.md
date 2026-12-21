# Rattle, AnTT & x86-Model Integration Guide

This document describes ModelFusion / HugOS IDE's phased integration of [`anthropics/rattle`](https://github.com/anthropics/rattle) (pinned reference commit `3237c1496bb7566637d2bacf51c67d8c984d4e56`, Apache-2.0).

---

## 1. What Rattle, AnTT, and `x86-model` Are

Upstream `anthropics/rattle` contains three primary research artifacts:

| Component | Description |
|---|---|
| **Rattle** (`rattle/`) | A Rust-like, dependently-typed systems programming language (`.rt` source files) with `requires` / `ensures` contracts, formal MIR semantics, and a self-hosted verified O3 backend targeting **x86-64 Linux (musl, no glibc)**. |
| **AnTT** (`antt/`) | A dependent type theory (Cartesian cubical type theory with higher inductive types) and Agda-like proof checker/assistant (`.antt` files, `antt-project.json`) in which Rattle contracts, specs (`specs/`), loop invariants (`proofs/Invariants.antt`), and proofs (`proofs/Lib.antt`) are written. Proof terms include `omega`, `grind`, `grind_qf`, `simp`, `rw`, `cc`, `search`, and `hlevel`. |
| **x86-model** (`x86-model/`) | A formal operational model of x86 processors (x86-TSO memory model) and Linux userspace processes implemented in Lean 4 and AnTT. |

---

## 2. Threat Model & Security Caveats

> [!CAUTION]
> **Research Preview — NOT Security Audited**
> Per upstream `anthropics/rattle` documentation:
> - Rattle is an **unmaintained research preview** and is **not accepting contributions**.
> - *"Rattle is not security audited, so it should not be used for deployment or verification of untrusted or malicious code."*
> - **NEVER** run Rattle or AnTT on untrusted third-party repositories or bug-bounty target code on the host OS.

Key security and trusted-computing-base (TCB) boundaries:

1. **Hostile Build & Cache Inputs**: Rattle/AnTT checks do not defend against hostile build files, malicious `MODULE.bazel` / `BUILD.bazel` rules, or forged AnTT/Bazel caches. Never share caches with untrusted inputs.
2. **Trusted Base Gaps**:
   - The frontend lowering from Rattle surface syntax to MIR does not currently have formal semantics and is part of the trusted base.
   - Bootstrapping the compiler depends on AnTT (currently unverified) and the Rust toolchain; theorems on the compiler do not strictly carry over to the statically linked `rattle` binary.
   - Proofs terminate at the x86/Linux model, which assumes bug-free hardware/kernel, no attached debugger, and no self-modifying `/proc` memory writes.
   - Programs built without proofs carry no guarantees; upstream `tools/` and `tests/` scripts are for trusted inputs only.
3. **Additive Only — Not a Replacement**: Rattle does **not** replace ModelFusion or RFCHunt's production formal verification ladder (`Lean 4`, `Z3`, `Dafny`, `Kani`, `Verus`, `Rocq`, `Isabelle`). Treat Rattle strictly as an additive, isolated container tool for trusted internal specs and reference proofs.
4. **Windows Host Incompatibility**:
   - Rattle targets **x86-64 Linux (musl, no glibc)** exclusively; there is no native Windows binary.
   - The full upstream repository cannot even be checked out natively on Windows NTFS because it contains Windows-reserved device names and wildcard characters (e.g. `antt/crates/antt-refiner/src/con.rs`, `antt/mathlib/third_party/mathlib/src/Names/Con.antt`, and `pushout_iso*.antt`).

---

## 3. Phased Integration Architecture

### Phase 1: Vendored Agent Skills (Completed — Zero Build)

The official upstream Agent Skills and Apache-2.0 attribution notice have been vendored into ModelFusion without pulling Windows-incompatible compiler/Bazel trees:

- [skills/rattle/SKILL.md](file:///c:/harfile/ModelFusion/skills/rattle/SKILL.md) — Rattle authoring, contracts, invariants, and proof-loop skill.
- [skills/rattle/references/errors.md](file:///c:/harfile/ModelFusion/skills/rattle/references/errors.md) — Common Rattle/AnTT error diagnostics.
- [skills/rattle/references/large.md](file:///c:/harfile/ModelFusion/skills/rattle/references/large.md) — Guidance for larger verified programs.
- [skills/rattle/references/lemmas.md](file:///c:/harfile/ModelFusion/skills/rattle/references/lemmas.md) — Standard list, bitvector, and float lemma reference.
- [skills/rattle/NOTICE](file:///c:/harfile/ModelFusion/skills/rattle/NOTICE) — Upstream Anthropic PBC Apache-2.0 notice.
- [skills/antt/SKILL.md](file:///c:/harfile/ModelFusion/skills/antt/SKILL.md) — AnTT syntax, tactics, and `antt-project.json` workflow skill.

### Phase 2: Isolated Linux Docker Runner Wrapper (Completed)

[scripts/rattle_runner.ps1](file:///c:/harfile/ModelFusion/scripts/rattle_runner.ps1) provides safe, opt-in diagnostics and isolated container execution without modifying Windows Registry or global `PATH`:

- **`--status` Diagnostics**: Checks Docker CLI/daemon availability, inspects whether `modelfusion-rattle:latest` exists locally, checks Phase 1 vendored skill presence, and reports runtime available physical RAM and free disk space.
- **Strict Container Isolation**: When invoked against a **trusted** local directory (`--workspace <TRUSTED_DIR>`), the wrapper enforces:
  - `--rm` (ephemeral container)
  - `--network=none` (no network egress)
  - `--cap-drop=ALL` (drop all Linux capabilities)
  - `--security-opt=no-new-privileges:true`
  - `--pids-limit=256`
  - Read-only workspace mount (`-v <trusted_dir>:/workspace:ro`) and an ephemeral `%TEMP%\rattle_out_*` scratch directory cleaned up automatically on exit.
- **Graceful Fallback**: If the optional Phase 3 `modelfusion-rattle:latest` image has not been built yet, the script fails cleanly with instructions rather than attempting an unrequested 4–6 hour Bazel build.

#### Usage

Check environment and image readiness:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\rattle_runner.ps1 --status
```

Run a check inside the isolated container against a **trusted** local project (requires Phase 3 image):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\rattle_runner.ps1 --workspace C:\path\to\trusted-rattle-project -- antt check src
```

### Phase 3: Optional Full Linux Bazel Bootstrap (Not Executed by Default)

Phase 3 builds the actual `rattle` and `antt` binaries inside an x86-64 Linux Docker image (`modelfusion-rattle:latest`). Only run this if you explicitly want local compiler/checker execution and can allocate:

- **Time**: ~4–6 hours for full Bazel bootstrap
- **Memory**: ~32 GiB available RAM
- **Environment**: Docker Desktop (WSL2 x86-64 Linux backend) or WSL2 Ubuntu with `bazelisk`, `rustup`, and GNU coreutils
- **Pinned Source**: `https://github.com/anthropics/rattle.git` at commit `3237c1496bb7566637d2bacf51c67d8c984d4e56`
- **Scope Recommendation**: Build `rattle` and `antt`; keep `x86-model/` optional unless running the Lean-based x86 Linux emulator demos.
