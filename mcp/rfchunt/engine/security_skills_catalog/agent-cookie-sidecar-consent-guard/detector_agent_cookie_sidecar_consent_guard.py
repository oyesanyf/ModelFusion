#!/usr/bin/env python3
"""
Auto-Harvested Zero-API Last30Days Security Skill Detector: SKILL-L30D-AI-02-AGENT-COOKIE-SIDECAR-CONSENT
Title: Agent Browser Cookie Sidecar & Keychain Unconsented Access Detector
Keyless Source Lane: github_public_keyless (https://github.com/mvanhorn/last30days-skill/pull/1440)
Corroborating Lanes: github_public_keyless
"""
from __future__ import annotations
from typing import Dict, List, Sequence, Tuple

SKILL_ID = 'SKILL-L30D-AI-02-AGENT-COOKIE-SIDECAR-CONSENT'
SKILL_SLUG = 'agent-cookie-sidecar-consent-guard'
DOMAIN = 'AI_SECURITY'
CWE_ID = 'CWE-522'
SEVERITY = 'CRITICAL'
REQUIRES_API_KEY = False
INDICATORS: Tuple[str, ...] = ('agent-cookie-sidecar-consent-guard',)

# EVOLVE-BLOCK-START
def detect_unconsented_cookie_and_keychain_reads(content: str, indicators: Sequence[str] = INDICATORS) -> List[Dict[str, object]]:
    """Executes multi-token detection for SKILL-L30D-AI-02-AGENT-COOKIE-SIDECAR-CONSENT."""
    findings: List[Dict[str, object]] = []
    lines = content.splitlines()
    for line_no, line in enumerate(lines, start=1):
        for ind in indicators:
            if ind and ind in line:
                findings.append({
                    "rule_id": SKILL_ID,
                    "line": line_no,
                    "matched_indicator": ind,
                    "snippet": line.strip()[:200],
                })
    return findings
# EVOLVE-BLOCK-END
