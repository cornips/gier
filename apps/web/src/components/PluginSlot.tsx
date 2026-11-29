import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { API } from '@/lib/api';
import { usePlugins } from '@/lib/plugins';
import type { PluginInfo } from '@/lib/types';

/** Places in the app where a plugin may add a small piece of its own (docs/plugins.md). */
export type PluginSlotName = 'product.history';

interface SlotModule {
  mountSlot?: (
    el: HTMLElement,
    opts: {
      slot: PluginSlotName;
      api: string;
      lang: string;
      productId?: number;
      /** Ask the app to reload what it shows, e.g. after the plugin changed something. */
      refresh: () => void;
    },
  ) => void | (() => void) | Promise<void | (() => void)>;
}

/** Renders what plugins add to one place; nothing when no plugin uses it. */
export function PluginSlot({
  name,
  productId,
  onRefresh,
}: {
  name: PluginSlotName;
  productId?: number;
  onRefresh: () => void;
}) {
  const plugins = usePlugins().filter((p) => p.entry && p.slots.includes(name));
  return (
    <>
      {plugins.map((p) => (
        <SlotHost key={p.name} plugin={p} name={name} productId={productId} onRefresh={onRefresh} />
      ))}
    </>
  );
}

function SlotHost({
  plugin,
  name,
  productId,
  onRefresh,
}: {
  plugin: PluginInfo;
  name: PluginSlotName;
  productId?: number;
  onRefresh: () => void;
}) {
  const { i18n } = useTranslation();
  const host = useRef<HTMLDivElement>(null);
  const refresh = useRef(onRefresh);
  refresh.current = onRefresh;

  useEffect(() => {
    const el = host.current;
    if (!el || !plugin.entry) return;
    let cleanup: void | (() => void);
    let cancelled = false;
    import(/* @vite-ignore */ plugin.entry)
      .then(async (mod: SlotModule) => {
        if (cancelled || !mod.mountSlot) return;
        cleanup = await mod.mountSlot(el, {
          slot: name,
          api: `${API}/plugins/${plugin.name}`,
          lang: i18n.language,
          productId,
          refresh: () => refresh.current(),
        });
        if (cancelled) cleanup?.();
      })
      .catch((e: unknown) => console.warn(`Plugin ${plugin.name} failed in ${name}`, e));
    return () => {
      cancelled = true;
      cleanup?.();
      el.replaceChildren();
    };
  }, [plugin.entry, plugin.name, name, productId, i18n.language]);

  return <div ref={host} data-plugin={plugin.name} data-slot={name} className="empty:hidden" />;
}
