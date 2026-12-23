#!/usr/bin/env python3
"""
Auto-Harvested Zero-API Last30Days Security Skill Detector: SKILL-L30D-HARVEST-APP-01-GHOST_THE_SHELL_CA
Title: Ghost in the Shell: Can a Log File Hijack an AI?
Keyless Source Lane: devto_public_keyless (https://dev.to/gramli/ghost-in-the-shell-can-a-log-file-hijack-an-ai-3gk)
Corroborating Lanes: devto_public_keyless
"""
from __future__ import annotations
from typing import Dict, List, Sequence, Tuple

SKILL_ID = 'SKILL-L30D-HARVEST-APP-01-GHOST_THE_SHELL_CA'
SKILL_SLUG = 'harvested-ghost-the-shell-can-log'
DOMAIN = 'APP_CODE_SECURITY'
CWE_ID = 'CWE-20'
SEVERITY = 'HIGH'
REQUIRES_API_KEY = False
INDICATORS: Tuple[str, ...] = ('harvested-ghost-the-shell-can-log',)

# EVOLVE-BLOCK-START
def detect_harvested_ghost_the_shell_can_log(content: str, indicators: Sequence[str] = INDICATORS) -> List[Dict[str, object]]:
    """Executes multi-token detection for SKILL-L30D-HARVEST-APP-01-GHOST_THE_SHELL_CA."""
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
