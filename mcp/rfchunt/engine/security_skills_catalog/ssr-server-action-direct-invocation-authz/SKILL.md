---
name: ssr-server-action-direct-invocation-authz
description: SSR / React Server Action Direct Invocation Missing Inline Authorization Detector (SKILL-L30D-APP-01-SSR-SERVER-ACTION-AUTH-BYPASS, CWE-306, Zero-API Last30Days Security Skill)
---

# SSR / React Server Action Direct Invocation Missing Inline Authorization Detector

- **Skill ID**: `SKILL-L30D-APP-01-SSR-SERVER-ACTION-AUTH-BYPASS`
- **Domain**: `APP_CODE_SECURITY`
- **Keyless Source Lane**: `reddit_keyless_json` (`requires_api_key: false`)
- **Corroborating Lanes**: `reddit_keyless_json`
- **Reference URL**: https://www.reddit.com/r/bugbounty/
- **CWE / Severity**: `CWE-306` (`HIGH`)
- **Community Engagement Score**: `93.5/100`

## Overview

Detects Next.js / React Server Actions ('use server') and RPC mutation handlers that perform database writes or sensitive state changes without verifying the caller's session/role inside the exported action body.

## Detection & Pentest Methodology

Scans 'use server' modules for exported async functions that invoke db/prisma/sql mutations (create, update, delete) without calling an authentication/session check.

## Remediation Invariant

Verify session authentication and object-level authorization inside every exported 'use server' function rather than relying solely on route middleware.
