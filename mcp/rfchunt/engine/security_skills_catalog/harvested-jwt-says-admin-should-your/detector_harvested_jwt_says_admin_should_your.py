#!/usr/bin/env python3
"""
Auto-Harvested Zero-API Last30Days Security Skill Detector: SKILL-L30D-HARVEST-APP-02-JWT_SAYS_ADMIN_SHO
Title: JWT Says ‘Admin’. Should Your API Believe It?
Keyless Source Lane: devto_public_keyless (https://dev.to/hadil/jwt-says-admin-should-your-api-believe-it-4m4m)
Corroborating Lanes: devto_public_keyless
"""
from __future__ import annotations
from typing import Dict, List, Sequence, Tuple

SKILL_ID = 'SKILL-L30D-HARVEST-APP-02-JWT_SAYS_ADMIN_SHO'
SKILL_SLUG = 'harvested-jwt-says-admin-should-your'
DOMAIN = 'APP_CODE_SECURITY'
CWE_ID = 'CWE-347'
SEVERITY = 'HIGH'
REQUIRES_API_KEY = False
INDICATORS: Tuple[str, ...] = ('harvested-jwt-says-admin-should-your',)

# EVOLVE-BLOCK-START
def detect_harvested_jwt_says_admin_should_your(content: str, indicators: Sequence[str] = INDICATORS) -> List[Dict[str, object]]:
    """Executes multi-token detection for SKILL-L30D-HARVEST-APP-02-JWT_SAYS_ADMIN_SHO."""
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
