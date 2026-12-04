# ADR 005: Cost captured at deduction, under the product lock

Status: accepted (owner review, Dec 3–4 2026)  
Source: Addendum §3

## Decision
Whoever deducts stock reads the current cost under the product row lock it already holds and stores it with the movement. Listing Management does this in finalization.ts under its existing lock.

## Why
Timestamp reconstruction can't be proven correct when transactions commit out of order.

## Notes
History before capture is labelled estimated or unknown.
