from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts import submit_to_wdsi


class FakeElement:
    def __init__(
        self,
        selector: str,
        *,
        visible: bool = True,
        readonly: bool = False,
        wait_for_error: Exception | None = None,
        on_click=None,
    ) -> None:
        self.selector = selector
        self._visible = visible
        self._readonly = readonly
        self._wait_for_error = wait_for_error
        self._on_click = on_click
        self.clicks: int = 0
        self.fills: list[str] = []
        self.attached_files: list[str] = []

    def is_visible(self) -> bool:
        return self._visible

    def wait_for(self, *, state: str = "visible", timeout: int = 0) -> None:
        if self._wait_for_error is not None:
            raise self._wait_for_error
        if state == "visible" and not self._visible:
            raise TimeoutError(f"{self.selector} did not become visible within {timeout}ms")

    def click(self, timeout: int | None = None) -> None:
        self.clicks += 1
        if self._on_click is not None:
            self._on_click(self)

    def fill(self, value: str, timeout: int | None = None) -> None:
        if not self._visible:
            raise AssertionError(f"Attempted to fill hidden element: {self.selector}")
        if self._readonly:
            raise AssertionError(f"Attempted to fill readonly element: {self.selector}")
        self.fills.append(value)

    def get_attribute(self, name: str) -> str | None:
        if name == "readonly" and self._readonly:
            return "readonly"
        return None

    def evaluate(self, script: str):
        if "readOnly" in script:
            return self._readonly
        return None

    def set_input_files(self, path: str, timeout: int | None = None) -> None:
        self.attached_files.append(path)


class FakeLocator:
    def __init__(self, element: FakeElement | None) -> None:
        self._element = element

    def count(self) -> int:
        return 1 if self._element is not None else 0

    @property
    def first(self) -> FakeElement:
        if self._element is None:
            raise AssertionError("Accessed .first on empty locator")
        return self._element


class FakePage:
    def __init__(self, initial_url: str, elements: dict[str, FakeElement]) -> None:
        self.url = initial_url
        self._elements = elements
        self.goto_calls: list[tuple[str, str | None, int | None]] = []

    def goto(self, url: str, wait_until: str | None = None, timeout: int | None = None) -> None:
        self.goto_calls.append((url, wait_until, timeout))

    def locator(self, selector: str) -> FakeLocator:
        return FakeLocator(self._elements.get(selector))


def _clear_tier1_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for var in (
        "MS_DEFENDER_SUBMISSION_TOKEN",
        "AZURE_CLIENT_ID",
        "AZURE_CLIENT_SECRET",
        "AZURE_TENANT_ID",
    ):
        monkeypatch.delenv(var, raising=False)


def _dummy_sig() -> dict:
    return {
        "signed": True,
        "status": "Valid",
        "status_message": "Signature verified.",
        "subject": "CN=HugOS IDE",
        "issuer": "CN=DigiCert",
        "thumbprint": "ABC123",
        "verifier": "mock",
    }


def _make_payload(file_path: Path) -> dict:
    return {
        "product": "HugOS IDE",
        "version": "1.0.0",
        "company": "ModelFusion",
        "email": "security@modelfusion.dev",
        "hashes": submit_to_wdsi.compute_hashes_and_size(file_path),
        "signature": _dummy_sig(),
        "comment": "Clean release binary.",
    }


def test_1_non_interactive_modes_skip_playwright_and_record_manifest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clear_tier1_env(monkeypatch)
    manifest_path = tmp_path / "reports" / "wdsi_submissions.json"
    sample = tmp_path / "cli.exe"
    sample.write_bytes(b"MZ-test-binary")

    monkeypatch.setattr(submit_to_wdsi, "MANIFEST_PATH", manifest_path)
    monkeypatch.setattr(submit_to_wdsi, "inspect_authenticode_signature", lambda p: _dummy_sig())
    monkeypatch.setitem(sys.modules, "playwright", None)
    monkeypatch.setitem(sys.modules, "playwright.sync_api", None)

    for mode_kwargs in (
        {"no_launch": True, "headless": False},
        {"no_launch": False, "headless": True},
    ):
        args = SimpleNamespace(
            product=None,
            company="ModelFusion",
            email="security@modelfusion.dev",
            dry_run=False,
            no_launch=mode_kwargs["no_launch"],
            headless=mode_kwargs["headless"],
            interactive=False,
            user_data_dir=None,
            no_dedupe=False,
            quiet=True,
        )
        res = submit_to_wdsi.submit_single_file(sample, args)
        assert res["status"] == "manifest_created"
        assert res["tier2_status"] == "skipped_requires_interactive_auth_and_captcha"

    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert len(data["submissions"]) == 2
    for entry in data["submissions"]:
        assert entry["status"] == "manifest_created"
        assert entry["tier2_status"] == "skipped_requires_interactive_auth_and_captcha"


def test_2_is_auth_redirect_url_matches_markers_case_insensitively() -> None:
    assert submit_to_wdsi.is_auth_redirect_url("https://LOGIN.MICROSOFTONLINE.COM/common/oauth2/v2.0/authorize")
    assert submit_to_wdsi.is_auth_redirect_url("https://login.live.com/oauth20_authorize.srf")
    assert submit_to_wdsi.is_auth_redirect_url("https://www.microsoft.com/en-us/WDSI/Auth/SignIn")
    assert not submit_to_wdsi.is_auth_redirect_url(submit_to_wdsi.PORTAL_URL)
    assert not submit_to_wdsi.is_auth_redirect_url("")


def test_3_interactive_fake_page_flows(tmp_path: Path) -> None:
    sample = tmp_path / "HugOS.msi"
    sample.write_bytes(b"MSI-payload")
    payload = _make_payload(sample)

    # (a) Hidden #formSubmitFilePanel / #CompanyName returns form_panel_not_visible without calling .fill()
    hidden_company = FakeElement("#CompanyName", visible=False)
    hidden_form_page = FakePage(
        submit_to_wdsi.PORTAL_URL,
        {
            "#formSubmitFilePanel": FakeElement("#formSubmitFilePanel", visible=False),
            "#CompanyName": hidden_company,
        },
    )
    res_a = submit_to_wdsi.try_tier2_browser_automation(
        payload,
        sample,
        dry_run=False,
        quiet=True,
        headless=False,
        interactive=True,
        shared_page=hidden_form_page,
        action_timeout_ms=50,
    )
    assert res_a is not None
    assert res_a["status"] == "form_panel_not_visible"
    assert res_a["skipped"] is True
    assert hidden_company.fills == []

    # (b) + (c) Visible persona panel clicks Software Developer + Continue, then prefills form safely
    form_panel = FakeElement("#formSubmitFilePanel", visible=False)

    def _reveal_form(_btn: FakeElement) -> None:
        form_panel._visible = True

    dev_btn = FakeElement("#SelectSoftwareDeveloper", visible=True)
    continue_btn = FakeElement("#btnTypeSelectedContinue", visible=True, on_click=_reveal_form)
    company_el = FakeElement("#CompanyName", visible=True)
    product_combo = FakeElement("#comboMsProduct", visible=True, readonly=True)
    emails_el = FakeElement("#textareaAddEmails", visible=True)
    comments_el = FakeElement("#textareaAddComments", visible=True)
    additional_email_el = FakeElement("#AdditionalCustomerEmail", visible=True)
    file_input_el = FakeElement('input[type="file"]', visible=True)
    captcha_el = FakeElement("#hipCaptchaRoot, #hipSolutionElementV, #hipSolutionElementA", visible=True)
    submit_btn = FakeElement("#btnSubmitForm", visible=True)

    full_page = FakePage(
        submit_to_wdsi.PORTAL_URL,
        {
            "#selectUserTypePanel": FakeElement("#selectUserTypePanel", visible=True),
            "#SelectSoftwareDeveloper": dev_btn,
            "#btnTypeSelectedContinue": continue_btn,
            "#formSubmitFilePanel": form_panel,
            "#CompanyName": company_el,
            "#comboMsProduct": product_combo,
            "#textareaAddEmails": emails_el,
            "#textareaAddComments": comments_el,
            "#AdditionalCustomerEmail": additional_email_el,
            'input[type="file"]': file_input_el,
            "#hipCaptchaRoot, #hipSolutionElementV, #hipSolutionElementA": captcha_el,
            "#btnSubmitForm": submit_btn,
        },
    )

    res_bc = submit_to_wdsi.try_tier2_browser_automation(
        payload,
        sample,
        dry_run=False,
        quiet=True,
        headless=False,
        interactive=True,
        shared_page=full_page,
        action_timeout_ms=100,
    )
    assert res_bc is not None
    assert dev_btn.clicks == 1
    assert continue_btn.clicks == 1
    assert company_el.fills == ["ModelFusion"]
    assert emails_el.fills == ["security@modelfusion.dev"]
    assert comments_el.fills == ["Clean release binary."]
    assert additional_email_el.fills == []
    assert product_combo.fills == []
    assert file_input_el.attached_files == [str(sample.resolve())]
    assert submit_btn.clicks == 0
    assert res_bc["captcha_detected"] is True
    assert res_bc["status"] == "awaiting_manual_captcha_and_submit"
    assert res_bc["skipped"] is False

    # (d) Auth redirect waits for #formSubmitFilePanel and returns auth_required_timeout on timeout
    login_input = FakeElement("#i0116", visible=True)
    auth_page = FakePage(
        "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
        {
            "#formSubmitFilePanel": FakeElement(
                "#formSubmitFilePanel",
                visible=False,
                wait_for_error=TimeoutError("Timed out waiting for sign-in"),
            ),
            "#i0116": login_input,
        },
    )
    res_d = submit_to_wdsi.try_tier2_browser_automation(
        payload,
        sample,
        dry_run=False,
        quiet=True,
        headless=False,
        interactive=True,
        shared_page=auth_page,
        auth_wait_timeout_sec=1,
        action_timeout_ms=50,
    )
    assert res_d is not None
    assert res_d["status"] == "auth_required_timeout"
    assert res_d["skipped"] is True
    assert login_input.fills == []


def test_4_sha256_deduplication_and_no_dedupe_flag(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clear_tier1_env(monkeypatch)
    bin_a = tmp_path / "a.exe"
    bin_b = tmp_path / "b.exe"
    identical_bytes = b"MZ-identical-payload-12345"
    bin_a.write_bytes(identical_bytes)
    bin_b.write_bytes(identical_bytes)

    manifest_dedupe = tmp_path / "reports" / "dedupe.json"
    monkeypatch.setattr(submit_to_wdsi, "REPO_ROOT", tmp_path)
    monkeypatch.setattr(submit_to_wdsi, "TARGET_BINARIES_ALL", ["a.exe", "b.exe"])
    monkeypatch.setattr(submit_to_wdsi, "MANIFEST_PATH", manifest_dedupe)

    sig_calls = 0
    tier2_calls = 0

    def fake_sig(path: Path) -> dict:
        nonlocal sig_calls
        sig_calls += 1
        return _dummy_sig()

    def fake_tier2(*args, **kwargs) -> dict:
        nonlocal tier2_calls
        tier2_calls += 1
        return {
            "tier": "Tier 2: Browser Automation (Playwright)",
            "status": "skipped_requires_interactive_auth_and_captcha",
            "skipped": True,
        }

    monkeypatch.setattr(submit_to_wdsi, "inspect_authenticode_signature", fake_sig)
    monkeypatch.setattr(submit_to_wdsi, "try_tier2_browser_automation", fake_tier2)
    monkeypatch.setattr(sys, "argv", ["submit_to_wdsi.py", "--all", "--no-launch", "--quiet"])

    assert submit_to_wdsi.main() == 0
    assert sig_calls == 1
    assert tier2_calls == 1

    data = json.loads(manifest_dedupe.read_text(encoding="utf-8"))
    assert len(data["submissions"]) == 2
    assert data["submissions"][0]["file_name"] == "a.exe"
    assert data["submissions"][1]["file_name"] == "b.exe"
    assert data["submissions"][1]["status"] == "duplicate_sha256_skipped"
    assert data["submissions"][1]["duplicate_of"] == "a.exe"

    # --no-dedupe disables deduplication
    manifest_no_dedupe = tmp_path / "reports" / "no_dedupe.json"
    monkeypatch.setattr(submit_to_wdsi, "MANIFEST_PATH", manifest_no_dedupe)
    sig_calls = 0
    tier2_calls = 0
    monkeypatch.setattr(
        sys, "argv", ["submit_to_wdsi.py", "--all", "--no-launch", "--no-dedupe", "--quiet"]
    )
    assert submit_to_wdsi.main() == 0
    assert sig_calls == 2
    assert tier2_calls == 2


def test_5_portal_url_includes_software_developer_persona() -> None:
    assert "?persona=SoftwareDeveloper" in submit_to_wdsi.PORTAL_URL


def test_6_atomic_write_json_retries_permission_error_and_leaves_no_tmp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "nested" / "wdsi_submissions.json"
    real_replace = os.replace
    attempts = 0

    def flaky_replace(src, dst):
        nonlocal attempts
        attempts += 1
        if attempts < 3:
            raise PermissionError("Simulated AV file lock")
        return real_replace(src, dst)

    monkeypatch.setattr(os, "replace", flaky_replace)
    monkeypatch.setattr(submit_to_wdsi.time, "sleep", lambda _sec: None)

    payload = {"version": "1.0", "submissions": [{"id": 1}]}
    submit_to_wdsi._atomic_write_json(target, payload)

    assert attempts == 3
    assert json.loads(target.read_text(encoding="utf-8")) == payload
    tmp_leftovers = list(target.parent.glob("*.tmp"))
    assert tmp_leftovers == []
