# ADR-006: Reading prices

- Status: Accepted
- Date: 2026-11-22

## Context

Shops expose prices in different ways and some render them with JavaScript.

## Decision

- Order: JSON-LD `Product/Offer` → microdata → learned CSS selectors → Cloudflare Browser Run `/content` for JavaScript pages.
- A polite fetcher: one request at a time per domain, a minimum interval, an honest user agent, bot-wall detection.
- Amended 2026-11-24: Gier no longer follows robots.txt. It does what its user would otherwise do by hand (search shops, open product pages, track prices) and reports only to that user; it does not index or republish. robots.txt is meant for crawlers of that kind.
- Adaptive interval of 4–12 hours with jitter and backoff on failures; heartbeat points when nothing changed.
- Amended 2026-12-11: every price is what you pay in the country you shop in (`GIER_COUNTRY`, default NL).
  - Prices without VAT get 21% added, in one place for every read. A store's own choice wins; without one, structured data (`valueAddedTaxIncluded: false`) or "excl. btw" with the incl. price beside it switches the store over, and a vague mention only flags it. Switching converts the store's stored prices too, so its history never mixes the two; prices a user typed in stay as typed.
  - A shop's version for another country under the same domain (`/de-en/` next to `/nl-en/`) is skipped: other prices, often no delivery here. Only language-country path segments count, since a single `/de/` or a `.de` domain can be a shop that delivers here. Per store, the user can add URL parts to skip. Listings Gier followed itself stop when they match; ones the user added stay.
- Amended 2026-12-22: a page can list several versions of a product (schema.org `ProductGroup`), as bol does for pack sizes. Each version is a product with its own page, so Gier takes the price of the version the page is about (by address or product number), never the group's "from" price. A page for the whole group counts as its first version in stock.
  - The pack size of a listing follows its page on every check, also for pages added by hand.
  - Listings read before this change that still carry the group's name lose the prices read for another version; prices a user typed in stay.
  - Country versions in two path segments (`/be/nl/`) are recognised too.

## Consequences

Low load on shops. Price history is a step series: a price holds until the next observation.
