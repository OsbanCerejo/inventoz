# ADR 004: One vendorTransactions table

Status: accepted (owner review, Dec 3–4 2026)  
Source: Spec §11

## Decision
Payments, credit memos, refunds and legacy settlements are one table with a type, plus vendorApplications for where value is applied.

## Why
One place to answer 'what did we pay or receive', one allocation mechanism.
