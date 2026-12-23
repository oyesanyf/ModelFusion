---
name: llm-structured-output-grammar-injection
description: LLM Structured-Output Extra-Field & Template/SQL Sink Injection Detector (SKILL-L30D-AI-05-STRUCTURED-OUTPUT-GRAMMAR-INJECTION, CWE-74, Zero-API Last30Days Security Skill)
---

# LLM Structured-Output Extra-Field & Template/SQL Sink Injection Detector

- **Skill ID**: `SKILL-L30D-AI-05-STRUCTURED-OUTPUT-GRAMMAR-INJECTION`
- **Domain**: `AI_SECURITY`
- **Keyless Source Lane**: `devto_public_keyless` (`requires_api_key: false`)
- **Corroborating Lanes**: `devto_public_keyless`
- **Reference URL**: https://dev.to/t/security
- **CWE / Severity**: `CWE-74` (`HIGH`)
- **Community Engagement Score**: `87.0/100`

## Overview

Detects LLM structured-output schemas permitting arbitrary extra fields (extra='allow' / additionalProperties: true) or forwarding unvalidated LLM JSON fields directly into Jinja2/template rendering or raw SQL queries.

## Detection & Pentest Methodology

Flags permissive structured-output schema configs and direct template/SQL interpolation of parsed LLM response fields.

## Remediation Invariant

Enforce extra='forbid' (additionalProperties: false) and strict enum/regex constraints on LLM structured outputs before passing fields to downstream sinks.
