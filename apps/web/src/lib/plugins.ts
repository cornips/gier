import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import {
  Gift,
  LayoutDashboard,
  MessageSquare,
  Puzzle,
  Settings,
  Shield,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import i18n from 'i18next';
import { api } from './api';
import type { PluginInfo } from './types';

/** Icons a plugin may pick for its menu items (docs/plugins.md). */
export const PLUGIN_ICONS: Record<string, LucideIcon> = {
  puzzle: Puzzle,
  wallet: Wallet,
  chart: LayoutDashboard,
  shield: Shield,
  gift: Gift,
  settings: Settings,
};

/** Icons a plugin may pick for its actions (docs/plugins.md). */
export const ACTION_ICONS: Record<string, LucideIcon> = {
  message: MessageSquare,
  puzzle: Puzzle,
  gift: Gift,
  shield: Shield,
};

/** Path of a plugin screen in the app. */
export const pluginPath = (name: string, path: string) => `/x/${name}/${path}`.replace(/\/$/, '');

/** The plugin screen that takes the place of a built-in one ("stores", "costs"), if any. */
export function replacement(plugins: PluginInfo[], screen: string) {
  for (const p of plugins)
    for (const n of p.nav) if (n.replaces === screen) return { plugin: p, item: n };
  return null;
}

/** The label in the current language, English as the fallback. */
export const pluginLabel = (label: Record<string, string>, lang: string) =>
  label[lang] ?? label.en ?? Object.values(label)[0] ?? '';

/**
 * What plugins add for this person. Installations without plugins answer with an empty list, so this
 * costs one small request and shows nothing.
 */
export function usePlugins() {
  const query = useQuery({
    queryKey: ['plugins'],
    queryFn: api.plugins,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const { data } = query;
  useEffect(() => {
    for (const p of data ?? [])
      for (const [lang, messages] of Object.entries(p.messages))
        i18n.addResources(lang, 'translation', messages);
  }, [data]);
  const list: PluginInfo[] = data ?? [];
  return Object.assign([...list], { loaded: !query.isPending });
}
