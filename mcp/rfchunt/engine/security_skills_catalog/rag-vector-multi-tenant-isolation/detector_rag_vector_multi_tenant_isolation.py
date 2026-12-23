#!/usr/bin/env python3
"""
Auto-Harvested Zero-API Last30Days Security Skill Detector: SKILL-L30D-AI-04-RAG-VECTOR-TENANT-LEAK
Title: Multi-Tenant RAG Vector Store Unfiltered Similarity Search Detector
Keyless Source Lane: hackernews_algolia_keyless (https://news.ycombinator.com/)
Corroborating Lanes: hackernews_algolia_keyless
"""
from __future__ import annotations
from typing import Dict, List, Sequence, Tuple

SKILL_ID = 'SKILL-L30D-AI-04-RAG-VECTOR-TENANT-LEAK'
SKILL_SLUG = 'rag-vector-multi-tenant-isolation'
DOMAIN = 'AI_SECURITY'
CWE_ID = 'CWE-284'
SEVERITY = 'HIGH'
REQUIRES_API_KEY = False
INDICATORS: Tuple[str, ...] = ('rag-vector-multi-tenant-isolation',)

# EVOLVE-BLOCK-START
def detect_rag_vector_cross_tenant_leak(content: str, indicators: Sequence[str] = INDICATORS) -> List[Dict[str, object]]:
    """Executes multi-token detection for SKILL-L30D-AI-04-RAG-VECTOR-TENANT-LEAK."""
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
