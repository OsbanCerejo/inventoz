# ADR 009: Outbox as event log

Status: accepted (owner review, Dec 3–4 2026)  
Source: Addendum §9

## Decision
purchasingOutbox carries notifications and domain events (payment.posted, …); an in-process worker reads it with FOR UPDATE SKIP LOCKED. No broker.

## Why
Complete history for a later QuickBooks sync at almost no cost.
