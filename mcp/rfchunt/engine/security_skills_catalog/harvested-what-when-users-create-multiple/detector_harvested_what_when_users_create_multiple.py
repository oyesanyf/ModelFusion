#!/usr/bin/env python3
"""
Auto-Harvested Zero-API Last30Days Security Skill Detector: SKILL-L30D-HARVEST-APP-01-WHAT_WHEN_USERS_CR
Title: What to do when users create multiple accounts to abuse your AI
Keyless Source Lane: devto_public_keyless (https://dev.to/hiper2d/what-to-do-when-users-create-multiple-accounts-to-abuse-your-ai-3mb2)
Corroborating Lanes: devto_public_keyless
"""
from __future__ import annotations
from typing import Dict, List, Sequence, Tuple

SKILL_ID = 'SKILL-L30D-HARVEST-APP-01-WHAT_WHEN_USERS_CR'
SKILL_SLUG = 'harvested-what-when-users-create-multiple'
DOMAIN = 'APP_CODE_SECURITY'
CWE_ID = 'CWE-20'
SEVERITY = 'HIGH'
REQUIRES_API_KEY = False
INDICATORS: Tuple[str, ...] = ('harvested-what-when-users-create-multiple',)

# EVOLVE-BLOCK-START
def detect_harvested_what_when_users_create_multiple(content: str, indicators: Sequence[str] = INDICATORS) -> List[Dict[str, object]]:
    """Executes multi-token detection for SKILL-L30D-HARVEST-APP-01-WHAT_WHEN_USERS_CR."""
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
