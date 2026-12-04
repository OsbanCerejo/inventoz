# ADR 007: Lookup tables over fixed codes

Status: accepted (owner review, Dec 3–4 2026)  
Source: Addendum §5

## Decision
Business lists (credit categories, payment methods, hold reasons, document kinds) are tables. ENUMs only for system states.

## Why
Adding a business value must not need a table rebuild.
