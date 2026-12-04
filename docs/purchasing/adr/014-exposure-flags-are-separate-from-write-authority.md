# ADR 014: Exposure flags are separate from write authority

Status: accepted (owner review, Dec 3–4 2026)  
Source: parallel-operation.md §8

## Decision
Exposure flags (purchasingFeatureFlags: area, mode off/read/write, audience) are runtime, reversible and server-enforced; admins don't bypass them; PURCHASING_ENABLED and PURCHASING_WRITES environment switches win. Write authority (purchasingAuthority) changes only through an approved cutover script with an approval reference, and only forward.

## Why
Hiding screens must be easy and safe; moving who writes a record must be deliberate.

## Notes
Implemented in modules/purchasing/flags (R0.6).
