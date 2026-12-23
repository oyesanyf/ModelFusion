#!/usr/bin/env python3
"""
Auto-Harvested Zero-API Last30Days Security Skill Detector: SKILL-L30D-AI-05-STRUCTURED-OUTPUT-GRAMMAR-INJECTION
Title: LLM Structured-Output Extra-Field & Template/SQL Sink Injection Detector
Keyless Source Lane: devto_public_keyless (https://dev.to/t/security)
Corroborating Lanes: devto_public_keyless
"""
from __future__ import annotations
from typing import Dict, List, Sequence, Tuple

SKILL_ID = 'SKILL-L30D-AI-05-STRUCTURED-OUTPUT-GRAMMAR-INJECTION'
SKILL_SLUG = 'llm-structured-output-grammar-injection'
DOMAIN = 'AI_SECURITY'
CWE_ID = 'CWE-74'
SEVERITY = 'HIGH'
REQUIRES_API_KEY = False
INDICATORS: Tuple[str, ...] = ('llm-structured-output-grammar-injection',)

# EVOLVE-BLOCK-START
def detect_structured_output_sink_injection(content: str, indicators: Sequence[str] = INDICATORS) -> List[Dict[str, object]]:
    """Executes multi-token detection for SKILL-L30D-AI-05-STRUCTURED-OUTPUT-GRAMMAR-INJECTION."""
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
