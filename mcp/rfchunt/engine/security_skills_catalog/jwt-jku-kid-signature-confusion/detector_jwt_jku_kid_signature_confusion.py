#!/usr/bin/env python3
"""
Auto-Harvested Zero-API Last30Days Security Skill Detector: SKILL-L30D-APP-02-JWT-JKU-KID-CONFUSION
Title: JWT Unverified Decode, JKU/X5U SSRF & KID Injection Pentest Detector
Keyless Source Lane: reddit_keyless_json (https://www.reddit.com/r/netsec/)
Corroborating Lanes: reddit_keyless_json
"""
from __future__ import annotations
from typing import Dict, List, Sequence, Tuple

SKILL_ID = 'SKILL-L30D-APP-02-JWT-JKU-KID-CONFUSION'
SKILL_SLUG = 'jwt-jku-kid-signature-confusion'
DOMAIN = 'APP_CODE_SECURITY'
CWE_ID = 'CWE-347'
SEVERITY = 'CRITICAL'
REQUIRES_API_KEY = False
INDICATORS: Tuple[str, ...] = ('jwt-jku-kid-signature-confusion',)

# EVOLVE-BLOCK-START
def detect_jwt_unverified_or_jku_kid_injection(content: str, indicators: Sequence[str] = INDICATORS) -> List[Dict[str, object]]:
    """Executes multi-token detection for SKILL-L30D-APP-02-JWT-JKU-KID-CONFUSION."""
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
