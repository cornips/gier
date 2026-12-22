import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Hono } from 'hono';
import type { User } from '@gier/db';
import type { Ctx } from '../context';
import {
  addListing,
  mergeProducts,
  setListingActive,
  rediscover,
  removeProduct,
  updateIdentity,
  type IdentityPatch,
} from '../services/catalogue';
import { publicDetail } from '../services/products';
import { APP_VERSION } from '../version';
import { Hooks, NO_HOOKS } from './hooks';

export type PluginEnv = { Variables: { user: User } };

/** A link in the main menu that opens one of the plugin's screens. */
export interface PluginNavItem {
  /** Path inside the plugin, e.g. "overview"; the app opens it at /x/<plugin>/<path>. */
  path: string;
  /** Label per language code; English is the fallback. */
  label: Record<string, string>;
  /** One of: puzzle, wallet, chart, shield, gift, settings. */
  icon?: string;
  /**
   * Takes the place of a built-in screen: "stores" or "costs". Its menu item goes away and its
   * address opens this screen instead. The first plugin that asks for a screen gets it.
   */
  replaces?: string;
}

/**
 * A field of a plugin form. Every text is a translation key, filled in by the plugin's `messages`.
 */
export type PluginFormField =
  | {
      name: string;
      type: 'choice';
      label: string;
      options: { value: string; label: string }[];
      /** Preselected option; the first one when left out. */
      default?: string;
    }
  | {
      name: string;
      type: 'text';
      label: string;
      placeholder?: string;
      minLength?: number;
      maxLength?: number;
      rows?: number;
    };

/**
 * An action the app shows on a fixed place and that opens a small form, rendered by the app itself
 * so it looks like the rest. Texts are translation keys (see `messages`).
 */
export interface PluginAction {
  /** Unique within the plugin. */
  id: string;
  /** Where: "app.info" = the bottom of the menu and of Settings, next to the version. */
  place: 'app.info';
  label: string;
  /** One of: message, puzzle, gift, shield. */
  icon?: string;
  form: {
    title: string;
    description?: string;
    /** Small print below the fields. */
    note?: string;
    submit: string;
    /** Shown after a successful post. */
    success: string;
    /** Shown when posting fails; `errors` overrides it per error code from the plugin's answer. */
    error: string;
    errors?: Record<string, string>;
    fields: PluginFormField[];
    /** Send along where the person was: page, app build, screen size, display mode, browser. */
    context?: boolean;
    /** Route of the plugin that receives the form as JSON, e.g. "/contact". */
    post: string;
  };
}

/** What the web app shows of a plugin for one signed-in person. */
export interface PluginUi {
  nav?: PluginNavItem[];
  /**
   * ES module in the plugin's public folder that renders its screens, e.g. "app.js". It exports
   * `mount(element, { api, appApi, path, lang, navigate, showProduct })` and may return a function
   * that cleans up.
   */
  entry?: string;
  /**
   * Places in the app where the plugin adds a piece of its own, rendered by `mountSlot` in `entry`.
   * Known: "product.history" (below the price chart of a product).
   */
  slots?: string[];
  /** Actions with a small form on fixed places, rendered by the app (see PluginAction). */
  actions?: PluginAction[];
  /** Extra translations per language, flat keys (e.g. "reason.no_credit"). */
  messages?: Record<string, Record<string, string>>;
}

export interface PluginApi {
  /** Folder name of the plugin. */
  name: string;
  /** Version of Gier that loaded the plugin. */
  version: string;
  ctx: Ctx;
  hooks: Hooks;
  /** Mounted at <base>/api/plugins/<name>, behind sign-in: `c.get('user')` is the person asking. */
  routes: Hono<PluginEnv>;
  /** A folder of its own next to the database, for files the plugin keeps. */
  dataDir: string;
  /** Read-only views of Gier's own data, in the shape the web app uses. */
  products: {
    /**
     * A product as every follower sees it: shared prices, history and advice, without anyone's
     * personal settings. Null when it does not exist. Show it with `showProduct` in the web app.
     */
    view(productId: number): unknown;
    /** Changes name, category and fingerprint (what discovery and matching look for). */
    update(productId: number, patch: IdentityPatch): unknown;
    /** Adds a store page by hand and reads its price once. */
    addListing(productId: number, url: string): Promise<unknown>;
    /** Switches a store page on or off. False when there is no such page. */
    setListingActive(listingId: number, active: boolean): boolean;
    /** Searches stores again as Gier's own run, optionally with another search text. Run id. */
    rediscover(productId: number, query?: string): number | null;
    /** Folds a duplicate into another product, with its followers, stores and history. */
    merge(fromId: number, intoId: number): boolean;
    /** Removes a product nobody follows, not even from an archive. */
    remove(productId: number): boolean;
  };
  /** Adds the plugin to the web app; a function answers per person (or null for nothing). */
  ui(ui: PluginUi | ((user: User) => PluginUi | null)): void;
  log(...args: unknown[]): void;
}

export type PluginSetup = (api: PluginApi) => void | Promise<void>;

export interface LoadedPlugin {
  name: string;
  routes: Hono<PluginEnv>;
  /** Served at <base>/plugins/<name>/ when it exists. */
  publicDir: string | null;
  ui: ((user: User) => PluginUi | null) | null;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENTRIES = ['index.js', 'index.mjs', 'index.ts'];

/**
 * Loads every plugin folder in GIER_PLUGINS_DIR. A folder holds an index file whose default export is
 * a setup function. A plugin that fails to load is skipped; Gier itself keeps running.
 */
export async function loadPlugins(
  ctx: Ctx,
  dir = ctx.env.GIER_PLUGINS_DIR,
): Promise<LoadedPlugin[]> {
  const root = resolve(process.cwd(), dir);
  if (!existsSync(root)) return [];
  if (!ctx.hooks || ctx.hooks === NO_HOOKS) ctx.hooks = new Hooks();
  const hooks = ctx.hooks;
  const loaded: LoadedPlugin[] = [];
  for (const name of readdirSync(root).sort()) {
    const folder = join(root, name);
    if (!statSync(folder).isDirectory()) continue;
    if (!NAME.test(name)) {
      console.warn(`Plugin folder "${name}" skipped: use lowercase letters, digits and dashes`);
      continue;
    }
    const entry = ENTRIES.map((f) => join(folder, f)).find((f) => existsSync(f));
    if (!entry) continue;
    try {
      const mod = (await import(pathToFileURL(entry).href)) as { default?: PluginSetup };
      if (typeof mod.default !== 'function') throw new Error('no default export');
      const plugin: LoadedPlugin = {
        name,
        routes: new Hono<PluginEnv>(),
        publicDir: existsSync(join(folder, 'public')) ? join(folder, 'public') : null,
        ui: null,
      };
      const dataDir =
        ctx.env.DATABASE_FILE === ':memory:'
          ? join(folder, '.data')
          : join(dirname(resolve(ctx.env.DATABASE_FILE)), 'plugins', name);
      await mod.default({
        name,
        version: APP_VERSION,
        ctx,
        hooks: scoped(hooks, name),
        routes: plugin.routes,
        dataDir,
        products: {
          view: (id) => publicDetail(ctx, id),
          update: (id, patch) => updateIdentity(ctx, id, patch),
          addListing: (id, url) => addListing(ctx, id, url),
          setListingActive: (id, active) => setListingActive(ctx, id, active),
          rediscover: (id, query) => rediscover(ctx, id, query),
          merge: (from, into) => mergeProducts(ctx, from, into),
          remove: (id) => removeProduct(ctx, id),
        },
        ui: (ui) => {
          plugin.ui = typeof ui === 'function' ? ui : () => ui;
        },
        log: (...args) => console.log(`[${name}]`, ...args),
      });
      loaded.push(plugin);
      console.log(`Plugin loaded: ${name}`);
    } catch (e) {
      console.error(`Plugin ${name} could not be loaded`, e);
    }
  }
  return loaded;
}

/** The same hooks, with handlers labelled by plugin so errors say who failed. */
function scoped(hooks: Hooks, owner: string): Hooks {
  return new Proxy(hooks, {
    get(target, prop, receiver) {
      if (prop === 'on') return (name: never, fn: never) => target.on(name, fn, owner);
      if (prop === 'filter') return (name: never, fn: never) => target.filter(name, fn, owner);
      const v = Reflect.get(target, prop, receiver) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}
