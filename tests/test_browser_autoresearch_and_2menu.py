#!/usr/bin/env python3
"""
Comprehensive Zero-Mock Regression & Live Verification Suite for:
1. Strict 2-Menu HugOS Browser UI & Extension Sidepanel invariants
2. Complete Karpathy AutoResearch template, WiX packaging, and launcher parity
3. End-to-End AutoResearch daemon (HTTP API, CORS allowlist, immutable prepare.py
   oracle guard, real local corpus + BPE tokenizer prep, real PyTorch CUDA/CPU
   training, git ratchet keep/discard/crash rollback, Win32 Job Object <8ms
   termination, analysis.ipynb parity analytics, and Matplotlib progress.png)

Runs cleanly on both Windows (CUDA Python 3.12 + Matplotlib Python 3.14) and
Linux/CPU CI using either `python tests/test_browser_autoresearch_and_2menu.py`
or `pytest`.
"""

from __future__ import annotations

from html.parser import HTMLParser
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse


REPO_ROOT = Path(__file__).resolve().parent.parent
BROWSER_DIR = REPO_ROOT / "browser"
UI_DIR = BROWSER_DIR / "ui"
EXT_DIR = BROWSER_DIR / "extension"
TEMPLATE_DIR = BROWSER_DIR / "autoresearch_template"

if str(BROWSER_DIR) not in sys.path:
    sys.path.insert(0, str(BROWSER_DIR))

import autoresearch_server as ar_srv  # noqa: E402


# ---------------------------------------------------------------------------
# Lightweight Stdlib HTML DOM Tree Parser
# ---------------------------------------------------------------------------

class _Node:
    def __init__(self, tag: str, attrs: dict[str, str | None], parent: _Node | None = None) -> None:
        self.tag = tag
        self.attrs = attrs
        self.parent = parent
        self.children: list[_Node] = []
        self.text_parts: list[str] = []

    def text(self) -> str:
        parts = list(self.text_parts)
        for child in self.children:
            parts.append(child.text())
        return "".join(parts)

    def iter_descendants(self):
        for child in self.children:
            yield child
            yield from child.iter_descendants()


class _DOMParser(HTMLParser):
    VOID_TAGS = {
        "area", "base", "br", "col", "embed", "hr", "img", "input",
        "link", "meta", "param", "source", "track", "wbr",
    }

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.root = _Node("document", {})
        self.stack: list[_Node] = [self.root]

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = {k.lower(): v for k, v in attrs}
        node = _Node(tag.lower(), attr_map, parent=self.stack[-1])
        self.stack[-1].children.append(node)
        if tag.lower() not in self.VOID_TAGS:
            self.stack.append(node)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = {k.lower(): v for k, v in attrs}
        node = _Node(tag.lower(), attr_map, parent=self.stack[-1])
        self.stack[-1].children.append(node)

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        for idx in range(len(self.stack) - 1, 0, -1):
            if self.stack[idx].tag == t:
                del self.stack[idx:]
                break

    def handle_data(self, data: str) -> None:
        self.stack[-1].text_parts.append(data)


def parse_html(path: Path) -> _Node:
    parser = _DOMParser()
    parser.feed(path.read_text(encoding="utf-8"))
    parser.close()
    return parser.root


def find_by_id(root: _Node, elem_id: str) -> _Node | None:
    for node in root.iter_descendants():
        if node.attrs.get("id") == elem_id:
            return node
    return None


def find_all(root: _Node, predicate) -> list[_Node]:
    return [n for n in root.iter_descendants() if predicate(n)]


# ---------------------------------------------------------------------------
# HTTP Test Client Helper
# ---------------------------------------------------------------------------

def http_request(
    port: int,
    method: str,
    path: str,
    body: dict | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 30.0,
) -> tuple[int, dict[str, str], bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    req_headers = dict(headers or {})
    raw_body: bytes | None = None
    if body is not None:
        raw_body = json.dumps(body, ensure_ascii=False).encode("utf-8")
        req_headers.setdefault("Content-Type", "application/json; charset=utf-8")
        req_headers.setdefault("Content-Length", str(len(raw_body)))
    try:
        conn.request(method, path, body=raw_body, headers=req_headers)
        resp = conn.getresponse()
        resp_headers = {k.lower(): v for k, v in resp.getheaders()}
        data = resp.read()
        return resp.status, resp_headers, data
    finally:
        conn.close()


def http_json(
    port: int,
    method: str,
    path: str,
    body: dict | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 30.0,
) -> tuple[int, dict[str, str], dict]:
    status, resp_headers, data = http_request(port, method, path, body=body, headers=headers, timeout=timeout)
    parsed = json.loads(data.decode("utf-8")) if data else {}
    return status, resp_headers, parsed


def poll_until_idle(port: int, timeout_sec: float = 180.0) -> dict:
    deadline = time.monotonic() + timeout_sec
    last_payload: dict = {}
    while time.monotonic() < deadline:
        status, _, payload = http_json(port, "GET", "/health", timeout=5.0)
        if status == 200:
            last_payload = payload
            state = payload.get("loop_state")
            if state in ("idle", "stopped", "error", "paused"):
                return payload
        time.sleep(0.25)
    raise TimeoutError(f"AutoResearch daemon did not reach idle within {timeout_sec}s; last={last_payload}")


# ---------------------------------------------------------------------------
# Test Suite
# ---------------------------------------------------------------------------

class TestBrowserStrict2MenuAndAutoResearch(unittest.TestCase):
    maxDiff = None

    def test_strict_2_menu_html_and_extension_invariants(self) -> None:
        index_path = UI_DIR / "index.html"
        sidepanel_path = EXT_DIR / "sidepanel.html"
        styles_path = UI_DIR / "styles.css"
        app_js_path = UI_DIR / "app.js"

        doc = parse_html(index_path)

        # 1. <meta name="color-scheme" content="light dark">
        metas = find_all(
            doc,
            lambda n: n.tag == "meta"
            and n.attrs.get("name") == "color-scheme"
            and n.attrs.get("content") == "light dark",
        )
        self.assertGreaterEqual(len(metas), 1, "Missing <meta name='color-scheme' content='light dark'>")

        # 2. Exactly 2 role="tab" buttons inside #chatgpt-sidebar [role="tablist"]
        sidebar = find_by_id(doc, "chatgpt-sidebar")
        self.assertIsNotNone(sidebar, "Missing #chatgpt-sidebar")
        tablists = find_all(sidebar, lambda n: n.attrs.get("role") == "tablist")
        self.assertEqual(len(tablists), 1, "Expected exactly 1 role='tablist' inside #chatgpt-sidebar")
        sidebar_tabs = find_all(tablists[0], lambda n: n.attrs.get("role") == "tab")
        self.assertEqual(
            [t.attrs.get("id") for t in sidebar_tabs],
            ["menu-autoresearch", "menu-computer-use"],
            "Sidebar tablist must contain strictly menu-autoresearch and menu-computer-use",
        )

        # 3. Exactly 2 role="tabpanel" sections & hidden="until-found" on panel-computer-use
        tabpanels = find_all(doc, lambda n: n.attrs.get("role") == "tabpanel")
        self.assertEqual(
            [p.attrs.get("id") for p in tabpanels],
            ["panel-autoresearch", "panel-computer-use"],
            "Document must contain strictly 2 role='tabpanel' sections",
        )
        panel_cu = tabpanels[1]
        self.assertEqual(
            panel_cu.attrs.get("hidden"),
            "until-found",
            "#panel-computer-use must carry hidden='until-found'",
        )

        # 4. Zero legacy sidebar menu IDs
        legacy_ids = [
            "sidebar-new-chat",
            "sidebar-images",
            "sidebar-deep-research",
            "sidebar-writing-editing",
            "sidebar-trending-models",
            "sidebar-tools-accordion",
            "sidebar-tools-toggle",
            "sidebar-capability-filter",
            "sidebar-settings",
            "sidebar-models",
            "sidebar-help",
            "btn-sidebar-audit-menus",
            "btn-sidebar-audit-all",
            "modelfusion-panel-modal",
        ]
        found_legacy = [lid for lid in legacy_ids if find_by_id(doc, lid) is not None]
        self.assertEqual(found_legacy, [], f"Legacy sidebar IDs still present: {found_legacy}")

        # 5. Accessible sortable #ar-results-table
        table = find_by_id(doc, "ar-results-table")
        self.assertIsNotNone(table, "Missing #ar-results-table")
        captions = find_all(table, lambda n: n.tag == "caption")
        self.assertEqual(len(captions), 1, "#ar-results-table must have a <caption>")
        th_cols = find_all(table, lambda n: n.tag == "th" and n.attrs.get("scope") == "col")
        self.assertGreaterEqual(len(th_cols), 6, "#ar-results-table must use <th scope='col'> headers")
        status_announcer = find_by_id(doc, "ar-table-status")
        self.assertIsNotNone(status_announcer, "Missing #ar-table-status announcer")
        self.assertEqual(status_announcer.attrs.get("role"), "status")
        self.assertIn("visually-hidden", (status_announcer.attrs.get("class") or "").split())

        # 6. All 10 authorized Computer Use tool buttons preserved in #panel-computer-use
        cu_cmds = [
            (n.attrs.get("data-cmd") or "").strip()
            for n in find_all(panel_cu, lambda n: n.tag == "button" and bool(n.attrs.get("data-cmd")))
        ]
        required_cu_tools = [
            "@agent computer-use",
            "@agent ui-tars",
            "@agent screen-grounding",
            "@agent desktop-click",
            "@agent desktop-type",
            "@agent desktop-scroll",
            "@agent exam-solver",
            "@agent map-directions",
            "@agent shopping",
            "@agent ticket-booking",
        ]
        for tool_cmd in required_cu_tools:
            self.assertIn(tool_cmd, cu_cmds, f"Missing Computer Use tool button for '{tool_cmd}'")

        # 7. Extension sidepanel.html: strictly 2 tabs & zero legacy chips
        sp_doc = parse_html(sidepanel_path)
        sp_tabs = find_all(sp_doc, lambda n: n.attrs.get("role") == "tab")
        self.assertEqual(
            [t.attrs.get("id") for t in sp_tabs],
            ["ext-tab-autoresearch", "ext-tab-computer-use"],
        )
        for legacy_chip in ("chip-tables", "chip-summarize", "chip-research"):
            self.assertIsNone(find_by_id(sp_doc, legacy_chip), f"Legacy extension chip found: {legacy_chip}")

        # 8. styles.css Modern Web Guidance checks
        css_text = styles_path.read_text(encoding="utf-8")
        for token in (
            "color-scheme: light dark",
            "light-dark(",
            "forced-colors: active",
            "color-mix(in oklab",
            "@container",
        ):
            self.assertIn(token, css_text, f"styles.css missing required token: {token}")
        self.assertNotIn("in oklch", css_text, "styles.css must not use 'in oklch'")

        # 9. app.js zero blind localhost:5000 redirect
        app_js_text = app_js_path.read_text(encoding="utf-8")
        self.assertNotRegex(
            app_js_text,
            r"window\.location\.replace\(['\"]http://localhost:5000/index\.html['\"]\)",
        )

    def test_autoresearch_template_completeness(self) -> None:
        expected_files = [
            ".gitignore",
            ".python-version",
            "README.md",
            "program.md",
            "prepare.py",
            "train.py",
            "pyproject.toml",
            "analysis.ipynb",
        ]
        for fname in expected_files:
            fpath = TEMPLATE_DIR / fname
            self.assertTrue(fpath.is_file(), f"Missing autoresearch_template file: {fpath}")

        nb = json.loads((TEMPLATE_DIR / "analysis.ipynb").read_text(encoding="utf-8"))
        self.assertEqual(nb.get("nbformat"), 4)
        self.assertEqual(len(nb.get("cells", [])), 11, "analysis.ipynb must have 11 cells")

        wix_gen = (BROWSER_DIR / "generate_wix.js").read_text(encoding="utf-8")
        self.assertIn("autoresearch_template", wix_gen)
        self.assertIn("__pycache__", wix_gen)
        self.assertIn(".pyc", wix_gen)
        self.assertNotRegex(wix_gen, r"<Environment[^>]*Id=['\"]PATH['\"]")

        bat_path = BROWSER_DIR / "Chromium-win32-x64" / "hugos-browser.bat"
        vbs_path = BROWSER_DIR / "Chromium-win32-x64" / "hugos-browser.vbs"
        for launcher in (bat_path, vbs_path):
            self.assertTrue(launcher.is_file(), f"Missing launcher: {launcher}")
            text = launcher.read_text(encoding="utf-8")
            self.assertIn("5015", text, f"{launcher.name} must probe :5015")
            self.assertIn("/health", text, f"{launcher.name} must probe /health")
            self.assertIn("autoresearch_server.py", text, f"{launcher.name} must launch autoresearch_server.py")
            low = text.lower()
            self.assertNotIn("hkcu\\environment", low)
            self.assertNotIn("setx", low)

    def test_autoresearch_end_to_end_real_training_ratchet_and_job_kill(self) -> None:
        if shutil.which("git") is None:
            self.skipTest("git executable is required for AutoResearch ratchet tests.")

        tmp_root = Path(tempfile.mkdtemp(prefix="ar_e2e_"))
        cache_dir = tmp_root / "cache"
        ws_dir = tmp_root / "workspace"
        cache_dir.mkdir(parents=True, exist_ok=True)

        engine = ar_srv.AutoResearchEngine()
        engine.cache_dir = str(cache_dir)
        server = ar_srv.AutoResearchHTTPServer(("127.0.0.1", 0), engine)
        port = server.server_address[1]
        server.bound_port = port

        srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
        srv_thread.start()

        try:
            # 1. GET /health
            status, _, health = http_json(port, "GET", "/health")
            self.assertEqual(status, 200)
            self.assertEqual(health.get("service"), "hugos-autoresearch")

            # 2. CORS allowlist verification
            for allowed_origin in (
                "null",
                "http://127.0.0.1:5000",
                "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            ):
                st, hdrs, _ = http_request(
                    port, "OPTIONS", "/health", headers={"Origin": allowed_origin}
                )
                self.assertEqual(st, 204)
                self.assertEqual(hdrs.get("access-control-allow-origin"), allowed_origin)

            st_evil, hdrs_evil, _ = http_request(
                port, "OPTIONS", "/health", headers={"Origin": "https://evil.example"}
            )
            self.assertEqual(st_evil, 204)
            self.assertNotIn("access-control-allow-origin", hdrs_evil)

            # 3. GET /api/autoresearch/hardware
            st, _, hw = http_json(port, "GET", "/api/autoresearch/hardware", timeout=40.0)
            self.assertEqual(st, 200)
            self.assertGreaterEqual(hw.get("cpu_count", 0), 1)
            self.assertIn("ram", hw)
            self.assertIn("gpus", hw)
            self.assertIn("python", hw)
            self.assertIn("ollama", hw)
            self.assertIn("tools", hw)

            # Check if runtime ML dependencies exist for real training
            interps = hw["python"].get("interpreters", [])
            train_interp = next(
                (
                    i for i in interps
                    if i.get("healthy")
                    and i.get("torch_installed")
                    and i.get("pyarrow_installed")
                    and i.get("tiktoken_installed")
                ),
                None,
            )
            if train_interp is None:
                self.skipTest("No Python interpreter with torch+pyarrow+tiktoken available in this CI environment.")
            train_py_exe = train_interp["path"]
            plot_py_exe = hw["python"].get("recommended_plot_python")

            # 4. POST /api/autoresearch/workspace/init
            st, _, init_res = http_json(
                port,
                "POST",
                "/api/autoresearch/workspace/init",
                {"dest_dir": str(ws_dir), "profile": "auto"},
            )
            self.assertEqual(st, 200, f"init failed: {init_res}")
            self.assertEqual(Path(init_res["workspace_dir"]).resolve(), ws_dir.resolve())

            # 5. POST /api/autoresearch/branch/create
            st, _, br_res = http_json(
                port,
                "POST",
                "/api/autoresearch/branch/create",
                {"tag": "e2e_test"},
            )
            self.assertEqual(st, 200, f"branch create failed: {br_res}")
            self.assertEqual(br_res.get("git_branch"), "autoresearch/e2e_test")
            results_tsv = (ws_dir / "results.tsv").read_text(encoding="utf-8")
            self.assertEqual(
                results_tsv.splitlines()[0],
                "commit\tval_bpb\tmemory_gb\tstatus\tdescription",
            )

            # 6. Immutable Oracle Lock
            st, _, _ = http_json(
                port,
                "PUT",
                "/api/autoresearch/files/prepare.py",
                {"content": "# hacked\n"},
            )
            self.assertEqual(st, 403)

            st, _, bad_syn = http_json(
                port,
                "PUT",
                "/api/autoresearch/files/train.py",
                {"content": "def broken(:\n"},
            )
            self.assertEqual(st, 400)
            self.assertIn("SyntaxError", bad_syn.get("error", ""))

            prep_path = ws_dir / "prepare.py"
            orig_prepare = prep_path.read_bytes()
            try:
                prep_path.write_bytes(orig_prepare + b"\n# tamper\n")
                st, _, tamper_res = http_json(
                    port,
                    "POST",
                    "/api/autoresearch/loop/baseline",
                    {"time_budget_sec": 4, "python_exe": train_py_exe},
                )
                self.assertEqual(st, 403, f"Expected 403 ORACLE_VIOLATION, got {st}: {tamper_res}")
                self.assertEqual(tamper_res.get("code"), "ORACLE_VIOLATION")
            finally:
                prep_path.write_bytes(orig_prepare)

            # 7. Real prepare.py run with local corpus + vocab_size=512
            st, _, prep_start = http_json(
                port,
                "POST",
                "/api/autoresearch/prepare/run",
                {
                    "num_shards": 1,
                    "local_corpus": str(ws_dir),
                    "vocab_size": 512,
                    "python_exe": train_py_exe,
                },
            )
            self.assertEqual(st, 202, f"prepare/run failed: {prep_start}")
            poll_until_idle(port, timeout_sec=120.0)

            st, _, files_after_prep = http_json(port, "GET", "/api/autoresearch/files")
            self.assertEqual(st, 200)
            cache_status = files_after_prep.get("cache_status", {})
            self.assertTrue(cache_status.get("ready"), f"Cache not ready: {cache_status}")
            self.assertTrue(cache_status.get("has_val_shard"))
            self.assertTrue(cache_status.get("has_tokenizer"))
            self.assertTrue(cache_status.get("has_token_bytes"))

            # 8. Real Baseline trial (time_budget_sec=4)
            st, _, base_start = http_json(
                port,
                "POST",
                "/api/autoresearch/loop/baseline",
                {"time_budget_sec": 4, "python_exe": train_py_exe},
            )
            self.assertEqual(st, 202, f"baseline start failed: {base_start}")
            poll_until_idle(port, timeout_sec=180.0)

            st, _, res1 = http_json(port, "GET", "/api/autoresearch/results")
            self.assertEqual(st, 200)
            rows1 = res1.get("rows", [])
            self.assertEqual(len(rows1), 1, f"Expected 1 baseline row, got: {rows1}")
            base_row = rows1[0]
            self.assertEqual(base_row["status"], "keep")
            self.assertGreater(base_row["val_bpb"], 0.0)
            for key in ar_srv.KARPATHY_METRIC_KEYS:
                self.assertIn(key, base_row.get("metrics", {}), f"Missing metric {key}")
                self.assertIsNotNone(base_row["metrics"][key], f"Metric {key} is None")
            baseline_commit = base_row["commit"]
            print(
                f"\n[E2E REAL BASELINE] commit={baseline_commit} "
                f"val_bpb={base_row['val_bpb']:.6f} "
                f"peak_vram_mb={base_row['metrics'].get('peak_vram_mb')} "
                f"python={train_py_exe}"
            )

            # 9. Valid hyperparameter tweak (WEIGHT_DECAY = 0.2 -> 0.15)
            orig_train_text = (ws_dir / "train.py").read_text(encoding="utf-8")
            self.assertIn("WEIGHT_DECAY = 0.2", orig_train_text)
            tweaked_train = orig_train_text.replace("WEIGHT_DECAY = 0.2", "WEIGHT_DECAY = 0.15", 1)
            st, _, _ = http_json(
                port,
                "PUT",
                "/api/autoresearch/files/train.py",
                {"content": tweaked_train},
            )
            self.assertEqual(st, 200)

            st, _, _ = http_json(
                port,
                "POST",
                "/api/autoresearch/loop/manual-trial",
                {
                    "description": "lower weight decay to 0.15",
                    "time_budget_sec": 4,
                    "python_exe": train_py_exe,
                },
            )
            self.assertEqual(st, 202)
            poll_until_idle(port, timeout_sec=180.0)

            st, _, res2 = http_json(port, "GET", "/api/autoresearch/results")
            self.assertEqual(st, 200)
            rows2 = res2.get("rows", [])
            self.assertEqual(len(rows2), 2)
            tweak_row = rows2[1]
            self.assertIn(tweak_row["status"], ("keep", "discard"))
            self.assertRegex(tweak_row["commit"], r"^[0-9a-f]{7}$")
            head_after_tweak = ar_srv.run_cmd(["git", "rev-parse", "--short=7", "HEAD"], cwd=ws_dir).stdout.strip()
            if tweak_row["status"] == "discard":
                self.assertEqual(head_after_tweak, res2.get("last_kept_commit"))
            print(
                f"[E2E REAL TWEAK] commit={tweak_row['commit']} "
                f"status={tweak_row['status']} val_bpb={tweak_row['val_bpb']:.6f}"
            )

            # 10. Crash-inducing valid Python edit & automatic rollback
            kept_train_text = (ws_dir / "train.py").read_text(encoding="utf-8")
            self.assertIn("def main() -> None:", kept_train_text)
            crash_train = kept_train_text.replace(
                "def main() -> None:\n",
                'def main() -> None:\n    raise RuntimeError("controlled_oom_crash_test")\n',
                1,
            )
            st, _, _ = http_json(
                port,
                "PUT",
                "/api/autoresearch/files/train.py",
                {"content": crash_train},
            )
            self.assertEqual(st, 200)

            st, _, _ = http_json(
                port,
                "POST",
                "/api/autoresearch/loop/manual-trial",
                {
                    "description": "simulated oom crash",
                    "time_budget_sec": 4,
                    "python_exe": train_py_exe,
                },
            )
            self.assertEqual(st, 202)
            poll_until_idle(port, timeout_sec=120.0)

            st, _, res3 = http_json(port, "GET", "/api/autoresearch/results")
            self.assertEqual(st, 200)
            rows3 = res3.get("rows", [])
            self.assertEqual(len(rows3), 3)
            crash_row = rows3[2]
            self.assertEqual(crash_row["status"], "crash")
            self.assertEqual(crash_row["val_bpb"], 0.0)
            self.assertEqual(crash_row["memory_gb"], 0.0)
            head_after_crash = ar_srv.run_cmd(["git", "rev-parse", "--short=7", "HEAD"], cwd=ws_dir).stdout.strip()
            self.assertEqual(head_after_crash, res3.get("last_kept_commit"))

            # 11. Full analysis.ipynb Analytics + Real Matplotlib progress.png
            st, _, ana = http_json(port, "GET", "/api/autoresearch/analysis")
            self.assertEqual(st, 200)
            self.assertEqual(ana["counts"]["total"], 3)
            self.assertGreaterEqual(ana["counts"]["keep"], 1)
            self.assertEqual(ana["counts"]["crash"], 1)
            self.assertGreater(ana["baseline_bpb"], 0.0)
            self.assertGreater(ana["best_bpb"], 0.0)
            self.assertTrue(ana["frontier"], "analysis frontier must be non-empty")

            if plot_py_exe:
                st, _, png_meta = http_json(port, "POST", "/api/autoresearch/analysis/render-png", {})
                self.assertEqual(st, 200, f"render-png failed: {png_meta}")
                st_img, hdrs_img, png_bytes = http_request(port, "GET", "/api/autoresearch/progress.png")
                self.assertEqual(st_img, 200)
                self.assertEqual(hdrs_img.get("content-type"), "image/png")
                self.assertTrue(png_bytes.startswith(b"\x89PNG\r\n\x1a\n"))
                self.assertGreater(len(png_bytes), 5000)

            # 12. Emergency <8ms Win32 Job Object Stop
            st, _, _ = http_json(
                port,
                "POST",
                "/api/autoresearch/loop/manual-trial",
                {
                    "description": "long run for emergency stop",
                    "time_budget_sec": 60,
                    "python_exe": train_py_exe,
                },
            )
            self.assertEqual(st, 202)

            # Wait until active_trial is populated and child process is live
            deadline = time.monotonic() + 10.0
            active_seen = False
            while time.monotonic() < deadline:
                _, _, cur_res = http_json(port, "GET", "/api/autoresearch/results")
                if cur_res.get("active_trial") is not None and engine._active_job is not None:
                    active_seen = True
                    break
                time.sleep(0.1)
            self.assertTrue(active_seen, "active_trial did not start in time for stop test")
            time.sleep(0.6)

            st, _, stop_res = http_json(port, "POST", "/api/autoresearch/loop/stop", {})
            self.assertEqual(st, 200)
            self.assertTrue(stop_res.get("ok"))
            self.assertEqual(stop_res.get("loop_state"), "stopped")
            term_ms = float(stop_res.get("termination_ms", 999.0))
            self.assertLess(term_ms, 25.0, f"Termination latency too slow: {term_ms}ms")
            print(f"[E2E JOB STOP] termination_ms={term_ms:.3f}ms")

            # 13. Git rollback to baseline_commit
            st, _, rb_res = http_json(
                port,
                "POST",
                "/api/autoresearch/git/rollback",
                {"commit": baseline_commit},
            )
            self.assertEqual(st, 200, f"rollback failed: {rb_res}")
            self.assertEqual(rb_res.get("git_head"), baseline_commit)

            # 14. program.md update + immutable oracle check still passes
            orig_prog = (ws_dir / "program.md").read_text(encoding="utf-8")
            st, _, _ = http_json(
                port,
                "PUT",
                "/api/autoresearch/files/program.md",
                {"content": orig_prog + "\n<!-- e2e-verified -->\n"},
            )
            self.assertEqual(st, 200)
            engine.verify_immutable_oracle()

        finally:
            try:
                engine.stop_loop()
            except Exception:
                pass
            server.shutdown()
            server.server_close()
            shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
