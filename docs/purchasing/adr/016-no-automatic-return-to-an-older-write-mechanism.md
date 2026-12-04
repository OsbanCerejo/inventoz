# ADR 016: No automatic return to an older write mechanism

Status: accepted (owner review, Dec 3–4 2026)  
Source: parallel-operation.md §9

## Decision
Once new-format records exist for a write type (firstNewRecordAt), it can't return to the legacy route through the registry. A reverse cutover is a documented, approved procedure. Hiding Purchasing never removes records.

## Why
Two mechanisms writing the same records would diverge silently.
