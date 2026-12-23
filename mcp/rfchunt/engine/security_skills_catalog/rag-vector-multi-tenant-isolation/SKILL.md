---
name: rag-vector-multi-tenant-isolation
description: Multi-Tenant RAG Vector Store Unfiltered Similarity Search Detector (SKILL-L30D-AI-04-RAG-VECTOR-TENANT-LEAK, CWE-284, Zero-API Last30Days Security Skill)
---

# Multi-Tenant RAG Vector Store Unfiltered Similarity Search Detector

- **Skill ID**: `SKILL-L30D-AI-04-RAG-VECTOR-TENANT-LEAK`
- **Domain**: `AI_SECURITY`
- **Keyless Source Lane**: `hackernews_algolia_keyless` (`requires_api_key: false`)
- **Corroborating Lanes**: `hackernews_algolia_keyless`
- **Reference URL**: https://news.ycombinator.com/
- **CWE / Severity**: `CWE-284` (`HIGH`)
- **Community Engagement Score**: `89.5/100`

## Overview

Detects vector database similarity queries (Chroma, Qdrant, Pinecone, Milvus, FAISS, pgvector) that retrieve top-k embeddings without enforcing a mandatory tenant_id / user_id / namespace metadata filter.

## Detection & Pentest Methodology

Inspects similarity_search, query_points, and collection.query calls for missing tenant/owner filter predicates.

## Remediation Invariant

Enforce mandatory tenant_id/user_id metadata filters and per-tenant namespaces on every vector similarity search query.
