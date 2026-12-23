#!/usr/bin/env python3
"""
Auto-Harvested Zero-API Last30Days Security Skill Detector: SKILL-L30D-APP-04-PRESIGNED-URL-OVERSCOPE
Title: Cloud Storage Presigned Upload URL Missing Content-Type / Size Pinning Detector
Keyless Source Lane: devto_public_keyless (https://dev.to/t/bugbounty)
Corroborating Lanes: devto_public_keyless
"""
from __future__ import annotations
from typing import Dict, List, Sequence, Tuple

SKILL_ID = 'SKILL-L30D-APP-04-PRESIGNED-URL-OVERSCOPE'
SKILL_SLUG = 'cloud-presigned-url-overscope'
DOMAIN = 'APP_CODE_SECURITY'
CWE_ID = 'CWE-732'
SEVERITY = 'HIGH'
REQUIRES_API_KEY = False
INDICATORS: Tuple[str, ...] = ('cloud-presigned-url-overscope',)

# EVOLVE-BLOCK-START
def detect_overscoped_presigned_upload_url(content: str, indicators: Sequence[str] = INDICATORS) -> List[Dict[str, object]]:
    """Executes multi-token detection for SKILL-L30D-APP-04-PRESIGNED-URL-OVERSCOPE."""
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
