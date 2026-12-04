# ADR 008: externalRefs table

Status: accepted (owner review, Dec 3–4 2026)  
Source: Addendum §5

## Decision
External ids (QuickBooks, banks, portals) live in one externalRefs table, not qboId columns.

## Why
Any future integration without a schema change.
