#!/usr/bin/env python3
"""
Auto-Harvested Zero-API Last30Days Security Skill Detector: SKILL-L30D-HARVEST-AI_-01-WEBMCP_ATTACK_LAB_
Title: WebMCP Attack Lab: Can an E-Shop Hijack Your AI Agent?
Keyless Source Lane: devto_public_keyless (https://dev.to/gramli/webmcp-attack-lab-can-an-e-shop-hijack-your-ai-agent-4oe5)
Corroborating Lanes: devto_public_keyless
"""
from __future__ import annotations
from typing import Dict, List, Sequence, Tuple

SKILL_ID = 'SKILL-L30D-HARVEST-AI_-01-WEBMCP_ATTACK_LAB_'
SKILL_SLUG = 'harvested-webmcp-attack-lab-can-shop'
DOMAIN = 'AI_SECURITY'
CWE_ID = 'CWE-77'
SEVERITY = 'HIGH'
REQUIRES_API_KEY = False
INDICATORS: Tuple[str, ...] = ('harvested-webmcp-attack-lab-can-shop',)

# EVOLVE-BLOCK-START
def detect_harvested_webmcp_attack_lab_can_shop(content: str, indicators: Sequence[str] = INDICATORS) -> List[Dict[str, object]]:
    """Executes multi-token detection for SKILL-L30D-HARVEST-AI_-01-WEBMCP_ATTACK_LAB_."""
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
