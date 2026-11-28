# ADR-017: Accounts behind an identity-aware proxy

- Status: Accepted
- Date: 2026-11-28
- Replaces: the users part of ADR-002
- Extends: ADR-009, ADR-014, ADR-016

## Context

ADR-002 chose one user and no accounts: whoever exposes Gier puts an authenticating reverse proxy in
front. In practice an installation is shared with a household or a few testers. They all saw and
changed the same products, and every notification went to everyone.

People want their own list and their own notifications. At the same time, two people following the
same product should not make Gier read the same pages twice or keep two price histories.

## Decision

### Who is signed in

- Gier still has no login of its own. `GIER_AUTH` says who a request comes from:
  - `none` (default): one user, as before.
  - `cloudflare-access`: every API request must carry the application token Cloudflare Access adds
    (`Cf-Access-Jwt-Assertion`, or the `CF_Authorization` cookie). Gier verifies its RS256 signature
    against the team's published keys, the issuer (`CF_ACCESS_TEAM_DOMAIN`), the audience
    (`CF_ACCESS_AUD`) and its validity window. The email claim is the account.
  - `header`: trust a header set by another authenticating proxy (`GIER_AUTH_HEADER`).
- Gier does not trust the plain `Cf-Access-Authenticated-User-Email` header. Anyone who can reach Gier
  around Access (the local network, the container port) can set it.
- Tokens without an email address (service tokens) are refused: they are not a person.
- Managing who has access stays in the proxy. Inside Gier everyone is equal: there are no admin roles
  and no user management.
- An account is created the first time someone makes a request. The subject is the lowercased email
  address; without accounts the one user has the subject `default`.

### What is shared and what is personal

- Shared: products (what they are: name, fingerprint, category, AI budget tier), listings, public prices
  and their history, stores and their rules (trust, loyalty card, preferences), learned exclusions,
  buy advice and the AI budget.
- Personal, in a **watch** per person and product: target price, notes and archiving. Alerts,
  notifications, push devices, the language, the weekly digest, discovery runs and Telegram links
  belong to one person.
- A product nobody follows (any more) is not checked.

### Suggestions

- While adding a product, Gier looks for products that someone follows and that match the new
  fingerprint, and offers to follow that one with its history.
- Suggestions show the product, never who follows it, and there is no list of what others follow: in a
  household that would give presents away.
- Following a suggestion needs a token (HMAC of user and product). Product ids alone are not enough,
  so nobody can walk through ids to see what others follow.
- Adding a product by a URL that Gier already follows follows that product.

### Store logins

- Store logins (ADR-014) are personal. A store session belongs to one user.
- For a listing at a store where followers have their own login, Gier reads the page once per login.
  A price read with a login is stored with that user and only shown to them; alerts for it only go to
  them. A store that needs a login is not read without one, unless nobody has logged in yet.
- When a login stops working, only its owner is asked to log in again.
- Buy advice is shared, so it uses public prices only and no one's target price.

### Notifications

- Notifications go to the person they are for, in their language. With the shared bot (ADR-016) the
  relay gets that person's pseudonymous subject, which is the same one their chat was linked with, so
  existing links keep working.
- Channels in the configuration file (ntfy, Home Assistant, an own Telegram bot) belong to one person
  with accounts: `GIER_CHANNELS_OWNER`. Without it they stay quiet. Without accounts they receive
  everything, as before.
- A push device belongs to whoever signed in on it last; the app registers it again when it starts.

### Costs (ADR-009)

- The monthly AI cap stays one shared budget. Calls are logged with the user whose request caused
  them. The costs page shows your own products by name and the rest as one line.

### From one user to accounts

- The database migration gives everything that existed to the one user (`default`). Nothing changes
  until `GIER_AUTH` is set.
- An `owners.json` in the data folder hands the products over, once, at startup:
  `{ "owners": { "email": [product id or exact name, …] }, "rest": "email" }`. A product can have
  several owners; each gets a copy of its target price, notes and alerts. `rest` gets the products
  nobody is named for, the store logins and the remaining notifications. Push devices register again.
  The file is renamed to `owners.applied.json` afterwards and ignored when accounts are off.

## Consequences

- Single-user installations keep working without changes.
- With `header`, safety depends on the proxy: Gier must not be reachable around it. Cloudflare Access
  with token checks does not have that weakness.
- Changing a product's shared fields (its name, fingerprint, AI tier) changes them for everyone who
  follows it.
- A user who follows a product at a login store without having logged in sees no price from that
  store, and is not reminded while someone else's login works.
