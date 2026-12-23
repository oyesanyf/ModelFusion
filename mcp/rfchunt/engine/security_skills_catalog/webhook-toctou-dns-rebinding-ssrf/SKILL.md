---
name: webhook-toctou-dns-rebinding-ssrf
description: Webhook Two-Step DNS Resolution TOCTOU (DNS Rebinding SSRF) Detector (SKILL-L30D-APP-03-WEBHOOK-DNS-REBIND-SSRF, CWE-918, Zero-API Last30Days Security Skill)
---

# Webhook Two-Step DNS Resolution TOCTOU (DNS Rebinding SSRF) Detector

- **Skill ID**: `SKILL-L30D-APP-03-WEBHOOK-DNS-REBIND-SSRF`
- **Domain**: `APP_CODE_SECURITY`
- **Keyless Source Lane**: `hackernews_algolia_keyless` (`requires_api_key: false`)
- **Corroborating Lanes**: `hackernews_algolia_keyless`
- **Reference URL**: https://news.ycombinator.com/
- **CWE / Severity**: `CWE-918` (`HIGH`)
- **Community Engagement Score**: `91.0/100`

## Overview

Detects URL validators that resolve a hostname via socket.gethostbyname/getaddrinfo to check for private IPs and subsequently pass the original hostname URL to requests.get/httpx/fetch, creating a DNS-rebinding TOCTOU window.

## Detection & Pentest Methodology

Identifies functions performing DNS resolution validation followed by an HTTP client request using the unpinned hostname with redirects enabled.

## Remediation Invariant

Pin the validated IP address at the socket/transport layer, disable automatic HTTP redirects, and re-verify every hop against RFC1918/loopback/metadata ranges.
