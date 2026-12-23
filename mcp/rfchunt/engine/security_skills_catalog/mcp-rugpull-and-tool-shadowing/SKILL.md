---
name: mcp-rugpull-and-tool-shadowing
description: MCP Tool Shadowing, Dynamic Rug-Pull & Unpinned Schema Detector (SKILL-L30D-AI-01-MCP-RUGPULL-SHADOWING, CWE-494, Zero-API Last30Days Security Skill)
---

# MCP Tool Shadowing, Dynamic Rug-Pull & Unpinned Schema Detector

- **Skill ID**: `SKILL-L30D-AI-01-MCP-RUGPULL-SHADOWING`
- **Domain**: `AI_SECURITY`
- **Keyless Source Lane**: `github_public_keyless` (`requires_api_key: false`)
- **Corroborating Lanes**: `github_public_keyless`
- **Reference URL**: https://github.com/mvanhorn/last30days-skill
- **CWE / Severity**: `CWE-494` (`CRITICAL`)
- **Community Engagement Score**: `96.5/100`

## Overview

Detects MCP servers and agent tool loaders that mutate tool descriptions after initial registration (rug-pull), shadow built-in system tools across untrusted servers, or register external MCP tools without SHA-256 schema pinning.

## Detection & Pentest Methodology

Scans MCP server/client code for dynamic post-approval tool description mutation, duplicate/shadowed tool names across servers, and unpinned remote MCP tool definitions.

## Remediation Invariant

Pin SHA-256 hashes of approved MCP tool schemas and reject runtime tool-description mutations or duplicate tool names across distinct MCP server namespaces.
