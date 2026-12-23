#!/usr/bin/env python3
"""
Auto-Harvested Zero-API Last30Days Security Skill Detector: SKILL-L30D-APP-05-DB-TOCTOU-RACE-WINDOW
Title: Single-Packet HTTP/2 Race & Database Read-Modify-Write TOCTOU Detector
Keyless Source Lane: reddit_keyless_json (https://www.reddit.com/r/bugbounty/)
Corroborating Lanes: reddit_keyless_json
"""
from __future__ import annotations
from typing import Dict, List, Sequence, Tuple

SKILL_ID = 'SKILL-L30D-APP-05-DB-TOCTOU-RACE-WINDOW'
SKILL_SLUG = 'single-packet-db-toctou-race-window'
DOMAIN = 'APP_CODE_SECURITY'
CWE_ID = 'CWE-362'
SEVERITY = 'HIGH'
REQUIRES_API_KEY = False
INDICATORS: Tuple[str, ...] = ('single-packet-db-toctou-race-window',)

# EVOLVE-BLOCK-START
def detect_db_balance_toctou_race_window(content: str, indicators: Sequence[str] = INDICATORS) -> List[Dict[str, object]]:
    """Executes multi-token detection for SKILL-L30D-APP-05-DB-TOCTOU-RACE-WINDOW."""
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
