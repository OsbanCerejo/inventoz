# ADR 003: Vendor-lock write path

Status: accepted (owner review, Dec 3–4 2026)  
Source: Addendum §4

## Decision
Every money command: insert a purchasingRequests row (idempotency), lock the vendor row FOR UPDATE, then invoices by ascending id; validate from sums of rows; write; recalculate counters by SUM; audit; outbox; commit. READ COMMITTED, deadlock retry up to 3 times.

## Why
One lock order removes lock cycles; recalculating from rows keeps counters honest; replays are safe.

## Notes
Receiving never takes a vendor lock.
