# Plugins

Gier can load plugins: extra code that runs inside the server, next to Gier, without changing Gier
itself. Examples are statistics for whoever runs an installation, a bridge to a home automation
system, or a house rule about how much AI may be used. Gier works the same without plugins.

A plugin runs with the same rights as Gier: it can read and write the database. Only install plugins
you trust.

## Where plugins live

`GIER_PLUGINS_DIR` (default `./plugins`, which is `/app/plugins` in the Docker image) holds one folder
per plugin. The folder name is the plugin's name: lowercase letters, digits and dashes.

```
plugins/
  my-plugin/
    index.js        # or index.mjs / index.ts; default export: setup function
    public/         # optional: files the web app may load (served at <base>/plugins/my-plugin/)
      app.js
```

A plugin that fails to load is skipped and logged; Gier starts anyway. In Docker, mount the folder or
build an image `FROM ghcr.io/cornips/gier` that copies plugins into `/app/plugins`.

## Setup function

```js
export default (gier) => {
  // gier.name, gier.version, gier.ctx (env, db, now), gier.hooks, gier.routes, gier.dataDir,
  // gier.products, gier.ui(), gier.log()
};
```

`gier.products` keeps the shared catalogue right:

- `view(id)`: a product as every follower sees it (shared prices, history and advice, nobody's
  personal settings), in the shape the web app uses, or `null`.
- `update(id, { name, category, fingerprint })`: what the product is; discovery and matching use the
  fingerprint (brand, line, variety, form, quantity, model, GTIN, locked fields).
- `addListing(id, url)`: a store page added by hand, its price read once.
- `setListingActive(listingId, active)`: switches a store page on or off.
- `rediscover(id, query?)`: a new store search as Gier's own run (nobody charged or notified).
- `merge(fromId, intoId)`: folds a duplicate into another product with its followers, stores and
  history.
- `remove(id)`: removes a product nobody follows, not even from an archive.

Packages that Gier itself uses (`hono`, `drizzle-orm`, `zod`, `@gier/db`) can be imported; anything
else must be bundled into the plugin.

## Hooks

Events tell a plugin what happened. Handlers run after the fact and cannot change it.

| Event            | When                                                              |
| ---------------- | ----------------------------------------------------------------- |
| `user.created`   | Someone signed in for the first time                              |
| `user.active`    | A signed-in person used the app (at most once an hour per person) |
| `price.recorded` | A price was stored for a listing: a change or the daily heartbeat |
| `ai.completed`   | An AI call finished and its cost was logged (ADR-009)             |

Filters let a plugin adjust a value Gier is about to use.

| Filter          | Value                                  | Used for                                                                    |
| --------------- | -------------------------------------- | --------------------------------------------------------------------------- |
| `ai.allow`      | `true`, or a reason code to decline    | Runs after Gier's own budget checks, before an AI call is made              |
| `history.since` | A date, or `null` for the full history | The earliest price one person sees of a product (synchronous handlers only) |

```js
gier.hooks.on('price.recorded', (p) => gier.log(`listing ${p.listingId}: ${p.priceCents}`));
gier.hooks.filter('ai.allow', (ok, { estimateEur }) => (estimateEur > 0.05 ? 'too_expensive' : ok));
```

A reason code from `ai.allow` reaches the app as the reason the AI step was skipped. Give it a text
with `messages` (below), for example `reason.too_expensive`.

A handler that throws is logged and skipped; it never breaks Gier.

## Routes

`gier.routes` is a [Hono](https://hono.dev) app mounted at `<base>/api/plugins/<name>`. Requests
pass Gier's sign-in first, so `c.get('user')` is the person asking. Checking who may do what is up to
the plugin.

```js
gier.routes.get('/hello', (c) => c.json({ hello: c.get('user').email }));
```

## Screens

A plugin can add items to the main menu and render their screens itself:

```js
gier.ui((user) => ({
  nav: [{ path: 'overview', label: { en: 'Overview', nl: 'Overzicht' }, icon: 'chart' }],
  entry: 'app.js', // in public/
  messages: { en: { 'reason.too_expensive': 'Too expensive for this installation' } },
}));
```

Return `null` to show nothing to that person. Icons: `puzzle`, `wallet`, `chart`, `shield`, `gift`,
`settings`.

A menu item with `replaces: 'stores'` or `replaces: 'costs'` takes the place of that built-in screen:
the built-in item leaves the menu and its address opens the plugin screen.

The app opens a menu item at `/x/<name>/<path>` and loads `entry` as an ES module:

```js
export function mount(element, { api, appApi, path, lang, navigate, showProduct }) {
  element.textContent = `Hello from ${api}, screen ${path}`;
  return () => {}; // optional clean-up
}
```

`api` is the plugin's route prefix and `appApi` Gier's own (to read, for example, `/costs`).
`navigate('other')` opens another screen of the plugin. `showProduct('/view/12')` loads a product
from that route of the plugin (for instance `gier.products.view`) and shows it read-only in the app's
own product view. The CSS
variables of the app (`--card`, `--border`, `--muted-foreground` and so on) are available for a look
that matches.

## Slots

A plugin can also add a small piece to a place in the app. List the places under `slots` and export
`mountSlot` from the same module:

```js
gier.ui(() => ({ entry: 'app.js', slots: ['product.history'] }));
```

```js
export function mountSlot(element, { slot, api, lang, productId, refresh }) {
  element.textContent = `Extra for product ${productId}`;
  // call refresh() after changing something, so the app reloads what it shows
}
```

| Slot              | Where                                     | Extra options |
| ----------------- | ----------------------------------------- | ------------- |
| `product.history` | Below the price history of a product page | `productId`   |

Leave the element empty to show nothing.

## Actions

An action is a button on a fixed place in the app that opens a small form. The app renders it with
its own components, so it looks like the rest. Every text is a translation key; give the texts with
`messages`.

```js
gier.ui(() => ({
  actions: [
    {
      id: 'contact',
      place: 'app.info', // bottom of the menu and of Settings, next to the version
      label: 'contact.open',
      icon: 'message', // message, puzzle, gift, shield
      form: {
        title: 'contact.title',
        description: 'contact.hint',
        note: 'contact.note',
        fields: [
          {
            name: 'topic',
            type: 'choice',
            label: 'contact.topic',
            options: [
              { value: 'question', label: 'contact.question' },
              { value: 'other', label: 'contact.other' },
            ],
          },
          {
            name: 'message',
            type: 'text',
            label: 'contact.message',
            minLength: 3,
            maxLength: 2000,
          },
        ],
        context: true, // send along: page, app build, screen size, display mode, browser
        post: '/contact', // a route of the plugin
        submit: 'contact.send',
        success: 'contact.thanks',
        error: 'contact.failed',
        errors: { too_many_requests: 'contact.tooMany' }, // by the `error` code of the answer
      },
    },
  ],
  messages: { en: { 'contact.open': 'Contact' /* … */ } },
}));
```

The form arrives at the route as JSON: the fields by name, `lang` and, with `context: true`, a
`context` object. Answer with an error status and `{ "error": "<code>" }` to show the matching text.
