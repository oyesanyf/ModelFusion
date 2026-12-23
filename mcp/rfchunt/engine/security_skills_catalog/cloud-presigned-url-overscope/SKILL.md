---
name: cloud-presigned-url-overscope
description: Cloud Storage Presigned Upload URL Missing Content-Type / Size Pinning Detector (SKILL-L30D-APP-04-PRESIGNED-URL-OVERSCOPE, CWE-732, Zero-API Last30Days Security Skill)
---

# Cloud Storage Presigned Upload URL Missing Content-Type / Size Pinning Detector

- **Skill ID**: `SKILL-L30D-APP-04-PRESIGNED-URL-OVERSCOPE`
- **Domain**: `APP_CODE_SECURITY`
- **Keyless Source Lane**: `devto_public_keyless` (`requires_api_key: false`)
- **Corroborating Lanes**: `devto_public_keyless`
- **Reference URL**: https://dev.to/t/bugbounty
- **CWE / Severity**: `CWE-732` (`HIGH`)
- **Community Engagement Score**: `86.5/100`

## Overview

Detects S3/GCS presigned upload URL generators (generate_presigned_url('put_object'), generate_presigned_post, getSignedUrl) that allow arbitrary ContentType, unbounded upload size, or user-controlled object key paths.

## Detection & Pentest Methodology

Scans presigned URL generation calls for missing ContentType restrictions, missing content-length-range conditions, or raw user key concatenation.

## Remediation Invariant

Enforce strict ContentType allowlists, content-length-range bounds, and server-generated UUID object keys on all presigned upload URLs.
