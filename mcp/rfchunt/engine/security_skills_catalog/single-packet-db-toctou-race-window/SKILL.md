---
name: single-packet-db-toctou-race-window
description: Single-Packet HTTP/2 Race & Database Read-Modify-Write TOCTOU Detector (SKILL-L30D-APP-05-DB-TOCTOU-RACE-WINDOW, CWE-362, Zero-API Last30Days Security Skill)
---

# Single-Packet HTTP/2 Race & Database Read-Modify-Write TOCTOU Detector

- **Skill ID**: `SKILL-L30D-APP-05-DB-TOCTOU-RACE-WINDOW`
- **Domain**: `APP_CODE_SECURITY`
- **Keyless Source Lane**: `reddit_keyless_json` (`requires_api_key: false`)
- **Corroborating Lanes**: `reddit_keyless_json`
- **Reference URL**: https://www.reddit.com/r/bugbounty/
- **CWE / Severity**: `CWE-362` (`HIGH`)
- **Community Engagement Score**: `92.0/100`

## Overview

Detects balance, quota, coupon, or vote handlers that read current state, check a threshold in application memory, and write back the updated value without row-level locking (FOR UPDATE) or atomic conditional updates.

## Detection & Pentest Methodology

Identifies check-then-act patterns on balance/credits/coupon/quota variables lacking SELECT ... FOR UPDATE, with_for_update(), or atomic SQL updates.

## Remediation Invariant

Use row-level locking (SELECT ... FOR UPDATE / with_for_update) or single-statement atomic conditional updates (UPDATE ... SET balance = balance - :amt WHERE balance >= :amt).
