# ADR 012: Holds come off the next payment

Status: accepted (owner review, Dec 3–4 2026)  
Source: Addendum §3

## Decision
An invoice-level hold withholds from the earliest-due amount first; a hold can also target one installment; several holds can apply.

## Why
Holding the latest installment left disputed money in the next payment, so the dashboard kept asking to pay it.

## Notes
Holds never reduce what is owed.
