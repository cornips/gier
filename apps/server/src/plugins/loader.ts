import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Hono } from 'hono';
import type { User } from '@gier/db';
import type { Ctx } from '../context';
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
}

/** What the web app shows of a plugin for one signed-in person. */
export interface PluginUi {
  nav?: PluginNavItem[];
  /**
   * ES module in the plugin's public folder that renders its screens, e.g. "app.js". It exports
   * `mount(element, { api, path, lang, navigate })` and may return a function that cleans up.
   */
  entry?: string;
  /**
   * Places in the app where the plugin adds a piece of its own, rendered by `mountSlot` in `entry`.
   * Known: "product.history" (below the price chart of a product).
   */
  slots?: string[];
  /** Extra translations per language, flat keys (e.g. "reason.no_credit"). */
  messages?: Record<string, Record<string, string>>;
}

export interface PluginApi {
  /** Folder name of the plugin. */
  name: string;
  ctx: Ctx;
  hooks: Hooks;
  /** Mounted at <base>/api/plugins/<name>, behind sign-in: `c.get('user')` is the person asking. */
  routes: Hono<PluginEnv>;
  /** A folder of its own next to the database, for files the plugin keeps. */
  dataDir: string;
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
        ctx,
        hooks: scoped(hooks, name),
        routes: plugin.routes,
        dataDir,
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
