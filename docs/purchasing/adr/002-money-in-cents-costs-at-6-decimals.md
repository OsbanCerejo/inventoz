# ADR 002: Money in cents, costs at 6 decimals

Status: accepted (owner review, Dec 3–4 2026)  
Source: Addendum §4, §5

## Decision
Money columns DECIMAL(13,2), integer cents in JavaScript. Line unit prices DECIMAL(14,4). Cost ledger, cost state and snapshots DECIMAL(18,6). Round half away from zero, only where an amount is derived; splits use the largest remainder.

## Why
Floating-point totals drift; costs need more precision than prices.

## Notes
Products.averagePrice stays DECIMAL(10,2) as a display copy.
