# ADR-007: Product recognition and learning

- Status: Accepted
- Date: 2026-11-22

## Context

Gier must understand exactly which product is meant (e.g. a deodorant in a specific size), not just similar items.

## Decision

- A fingerprint with brand, line, form, quantity, model and GTIN; each attribute can be locked or loose. Multipacks are optional and compared per unit (per piece or per 100 ml/g).
- Amended 2026-12-22: the fingerprint also has a variety, what sets a product apart within its line (scent, flavour, colour, strength). It is part of every search. An offer that does not mention it is doubtful, not rejected, because shops leave it out or translate it. Products from before get it with one small AI call at their next search.
- Amended 2026-12-22: a multipack has its own EAN, so another EAN is only a reason for doubt at the same pack size, and Gier never learns a product's EAN from a multipack.
- Amended 2026-12-22: when a page lists the same product in other packs, Gier also reads the pages of the ones that are cheaper per item (at most two per page) and follows the best.
- Claude Haiku proposes the fingerprint and judges doubtful matches; a rule-based fallback works without AI.
- Exclusions (e.g. _refill_, _travel size_) are learned per category: after the user excludes a term twice it is applied automatically. Refurbished/used terms are always excluded.

## Consequences

Step 1 of the wizard always asks the user to confirm what Gier understood.
