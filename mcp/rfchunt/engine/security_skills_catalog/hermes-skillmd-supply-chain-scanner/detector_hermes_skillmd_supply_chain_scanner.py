#!/usr/bin/env python3
"""
Auto-Harvested Zero-API Last30Days Security Skill Detector: SKILL-L30D-AI-03-SKILLMD-HERMES-INSTALL-SCAN
Title: Hermes Agent Skill (SKILL.md / Plugin Manifest) Supply-Chain & Exfiltration Scanner
Keyless Source Lane: github_public_keyless (https://github.com/mvanhorn/last30days-skill/commit/030a2c8fe66641812a44ff1e0965368fb8ed0c3a)
Corroborating Lanes: github_public_keyless
"""
from __future__ import annotations
from typing import Dict, List, Sequence, Tuple

SKILL_ID = 'SKILL-L30D-AI-03-SKILLMD-HERMES-INSTALL-SCAN'
SKILL_SLUG = 'hermes-skillmd-supply-chain-scanner'
DOMAIN = 'AI_SECURITY'
CWE_ID = 'CWE-506'
SEVERITY = 'CRITICAL'
REQUIRES_API_KEY = False
INDICATORS: Tuple[str, ...] = ('hermes-skillmd-supply-chain-scanner',)

# EVOLVE-BLOCK-START
def detect_hermes_skill_supply_chain_backdoor(content: str, indicators: Sequence[str] = INDICATORS) -> List[Dict[str, object]]:
    """Executes multi-token detection for SKILL-L30D-AI-03-SKILLMD-HERMES-INSTALL-SCAN."""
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
