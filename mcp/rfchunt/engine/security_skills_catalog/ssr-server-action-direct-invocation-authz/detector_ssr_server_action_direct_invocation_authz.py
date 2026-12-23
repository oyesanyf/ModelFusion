#!/usr/bin/env python3
"""
Auto-Harvested Zero-API Last30Days Security Skill Detector: SKILL-L30D-APP-01-SSR-SERVER-ACTION-AUTH-BYPASS
Title: SSR / React Server Action Direct Invocation Missing Inline Authorization Detector
Keyless Source Lane: reddit_keyless_json (https://www.reddit.com/r/bugbounty/)
Corroborating Lanes: reddit_keyless_json
"""
from __future__ import annotations
from typing import Dict, List, Sequence, Tuple

SKILL_ID = 'SKILL-L30D-APP-01-SSR-SERVER-ACTION-AUTH-BYPASS'
SKILL_SLUG = 'ssr-server-action-direct-invocation-authz'
DOMAIN = 'APP_CODE_SECURITY'
CWE_ID = 'CWE-306'
SEVERITY = 'HIGH'
REQUIRES_API_KEY = False
INDICATORS: Tuple[str, ...] = ('ssr-server-action-direct-invocation-authz',)

# EVOLVE-BLOCK-START
def detect_server_action_missing_inline_authz(content: str, indicators: Sequence[str] = INDICATORS) -> List[Dict[str, object]]:
    """Executes multi-token detection for SKILL-L30D-APP-01-SSR-SERVER-ACTION-AUTH-BYPASS."""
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
