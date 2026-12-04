# ADR 015: Legacy routes become clients of the owning service

Status: accepted (owner review, Dec 3–4 2026)  
Source: parallel-operation.md §3

## Decision
When a write type moves, the Invoice Tracker route calls the owning service, or refuses with 409 and a message (legacyWriteGuard). No dual writes. The compatibility projection into legacy payment fields is written by the owning service in its own transaction.

## Why
One write path per record type, two screens.
