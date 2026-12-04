# ADR 010: Private documents

Status: accepted (owner review, Dec 3–4 2026)  
Source: Addendum §15

## Decision
/uploads is closed (R1.1). Documents are served only through signed-in routes with a permission check; new uploads are stored with sha256.

## Why
Confidential invoices and proofs are public today.

## Notes
No frontend consumer of /uploads was found in code; the owner checks 14 days of access logs first.
