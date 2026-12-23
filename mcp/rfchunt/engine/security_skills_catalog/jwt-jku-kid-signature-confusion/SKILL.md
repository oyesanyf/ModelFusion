---
name: jwt-jku-kid-signature-confusion
description: JWT Unverified Decode, JKU/X5U SSRF & KID Injection Pentest Detector (SKILL-L30D-APP-02-JWT-JKU-KID-CONFUSION, CWE-347, Zero-API Last30Days Security Skill)
---

# JWT Unverified Decode, JKU/X5U SSRF & KID Injection Pentest Detector

- **Skill ID**: `SKILL-L30D-APP-02-JWT-JKU-KID-CONFUSION`
- **Domain**: `APP_CODE_SECURITY`
- **Keyless Source Lane**: `reddit_keyless_json` (`requires_api_key: false`)
- **Corroborating Lanes**: `reddit_keyless_json`
- **Reference URL**: https://www.reddit.com/r/netsec/
- **CWE / Severity**: `CWE-347` (`CRITICAL`)
- **Community Engagement Score**: `94.5/100`

## Overview

Detects JWT handling flaws where verify_signature is disabled, alg='none' is permitted, jku/x5u header URLs are fetched dynamically without origin pinning, or unvalidated kid headers flow into file paths or SQL queries.

## Detection & Pentest Methodology

Matches jwt.decode(..., verify=False / verify_signature=False), unpinned unverified_header['jku'/'x5u'] fetches, and raw unverified_header['kid'] usage.

## Remediation Invariant

Always enforce cryptographic signature verification with an explicit asymmetric algorithm allowlist and pin JWKS keys to a static trusted issuer configuration.
