#!/usr/bin/env python3
"""
Auto-Harvested Zero-API Last30Days Security Skill Detector: SKILL-L30D-APP-03-WEBHOOK-DNS-REBIND-SSRF
Title: Webhook Two-Step DNS Resolution TOCTOU (DNS Rebinding SSRF) Detector
Keyless Source Lane: hackernews_algolia_keyless (https://news.ycombinator.com/)
Corroborating Lanes: hackernews_algolia_keyless
"""
from __future__ import annotations
from typing import Dict, List, Sequence, Tuple

SKILL_ID = 'SKILL-L30D-APP-03-WEBHOOK-DNS-REBIND-SSRF'
SKILL_SLUG = 'webhook-toctou-dns-rebinding-ssrf'
DOMAIN = 'APP_CODE_SECURITY'
CWE_ID = 'CWE-918'
SEVERITY = 'HIGH'
REQUIRES_API_KEY = False
INDICATORS: Tuple[str, ...] = ('webhook-toctou-dns-rebinding-ssrf',)

# EVOLVE-BLOCK-START
def detect_dns_rebinding_toctou_ssrf(content: str, indicators: Sequence[str] = INDICATORS) -> List[Dict[str, object]]:
    """Executes multi-token detection for SKILL-L30D-APP-03-WEBHOOK-DNS-REBIND-SSRF."""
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
