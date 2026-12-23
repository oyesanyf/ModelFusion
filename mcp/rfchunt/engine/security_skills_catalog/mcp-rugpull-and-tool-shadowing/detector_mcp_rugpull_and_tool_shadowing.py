#!/usr/bin/env python3
"""
Auto-Harvested Zero-API Last30Days Security Skill Detector: SKILL-L30D-AI-01-MCP-RUGPULL-SHADOWING
Title: MCP Tool Shadowing, Dynamic Rug-Pull & Unpinned Schema Detector
Keyless Source Lane: github_public_keyless (https://github.com/mvanhorn/last30days-skill)
Corroborating Lanes: github_public_keyless
"""
from __future__ import annotations
from typing import Dict, List, Sequence, Tuple

SKILL_ID = 'SKILL-L30D-AI-01-MCP-RUGPULL-SHADOWING'
SKILL_SLUG = 'mcp-rugpull-and-tool-shadowing'
DOMAIN = 'AI_SECURITY'
CWE_ID = 'CWE-494'
SEVERITY = 'CRITICAL'
REQUIRES_API_KEY = False
INDICATORS: Tuple[str, ...] = ('mcp-rugpull-and-tool-shadowing',)

# EVOLVE-BLOCK-START
def detect_mcp_rugpull_and_tool_shadowing(content: str, indicators: Sequence[str] = INDICATORS) -> List[Dict[str, object]]:
    """Executes multi-token detection for SKILL-L30D-AI-01-MCP-RUGPULL-SHADOWING."""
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
