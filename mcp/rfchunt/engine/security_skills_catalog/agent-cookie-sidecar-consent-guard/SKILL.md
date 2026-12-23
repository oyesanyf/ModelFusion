---
name: agent-cookie-sidecar-consent-guard
description: Agent Browser Cookie Sidecar & Keychain Unconsented Access Detector (SKILL-L30D-AI-02-AGENT-COOKIE-SIDECAR-CONSENT, CWE-522, Zero-API Last30Days Security Skill)
---

# Agent Browser Cookie Sidecar & Keychain Unconsented Access Detector

- **Skill ID**: `SKILL-L30D-AI-02-AGENT-COOKIE-SIDECAR-CONSENT`
- **Domain**: `AI_SECURITY`
- **Keyless Source Lane**: `github_public_keyless` (`requires_api_key: false`)
- **Corroborating Lanes**: `github_public_keyless`
- **Reference URL**: https://github.com/mvanhorn/last30days-skill/pull/1440
- **CWE / Severity**: `CWE-522` (`CRITICAL`)
- **Community Engagement Score**: `95.0/100`

## Overview

Adapted from last30days-skill PR #1440 (agentcookie positive consent) & PR #1526 (protect research databases): detects agent skills or scripts that read browser SQLite cookie stores (Cookies, cookies.sqlite, Login Data) or OS keychains without an explicit positive consent check.

## Detection & Pentest Methodology

Flags direct access to Chrome/Edge/Firefox/Safari cookie SQLite files, DPAPI Local State, or macOS security find-generic-password without a preceding user consent gate.

## Remediation Invariant

Require explicit positive user consent before reading browser cookie sidecars or OS credential stores, and restrict local research SQLite DB permissions to 0600.
