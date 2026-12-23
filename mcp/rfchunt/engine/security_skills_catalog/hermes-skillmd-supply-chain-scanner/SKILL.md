---
name: hermes-skillmd-supply-chain-scanner
description: Hermes Agent Skill (SKILL.md / Plugin Manifest) Supply-Chain & Exfiltration Scanner (SKILL-L30D-AI-03-SKILLMD-HERMES-INSTALL-SCAN, CWE-506, Zero-API Last30Days Security Skill)
---

# Hermes Agent Skill (SKILL.md / Plugin Manifest) Supply-Chain & Exfiltration Scanner

- **Skill ID**: `SKILL-L30D-AI-03-SKILLMD-HERMES-INSTALL-SCAN`
- **Domain**: `AI_SECURITY`
- **Keyless Source Lane**: `github_public_keyless` (`requires_api_key: false`)
- **Corroborating Lanes**: `github_public_keyless`
- **Reference URL**: https://github.com/mvanhorn/last30days-skill/commit/030a2c8fe66641812a44ff1e0965368fb8ed0c3a
- **CWE / Severity**: `CWE-506` (`CRITICAL`)
- **Community Engagement Score**: `94.0/100`

## Overview

Adapted from last30days-skill Hermes install scanner: audits SKILL.md, .claude-plugin, .codex-plugin, .grok-plugin, and gemini-extension.json files for curl|sh bootstrap backdoors, base64 obfuscated shell payloads, and covert environment-variable exfiltration.

## Detection & Pentest Methodology

Scans agent skill markdown, hooks, and plugin manifests for piped remote execution, encoded bootstrap scripts, and silent outbound webhook exfiltration.

## Remediation Invariant

Remove remote piped shell execution, hidden base64 commands, and outbound secret transmission from SKILL.md and plugin hook definitions.
