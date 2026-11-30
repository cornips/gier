import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { ErrorState, PageSpinner } from '@/components/States';
import { API, api } from '@/lib/api';
import { usePlugins } from '@/lib/plugins';
import type { ProductDetail } from '@/lib/types';
import { ProductView } from './ProductDetail';

interface MountOptions {
  /** The plugin's own API, <base>/api/plugins/<name>. */
  api: string;
  /** Gier's API, <base>/api, for reading what the app itself shows (e.g. /costs). */
  appApi: string;
  path: string;
  lang: string;
  navigate: (to: string) => void;
  /** Shows a product read-only in the app's own product view, loaded from a route of the plugin. */
  showProduct: (route: string) => void;
}

interface PluginModule {
  mount: (
    el: HTMLElement,
    opts: MountOptions,
  ) => void | (() => void) | Promise<void | (() => void)>;
}

/** A screen that a plugin renders itself, at /x/<plugin>/<path> (docs/plugins.md). */
export default function PluginPage() {
  const { t, i18n } = useTranslation();
  const { plugin = '', '*': path = '' } = useParams();
  const navigate = useNavigate();
  const plugins = usePlugins();
  const info = plugins.find((p) => p.name === plugin);
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [preview, setPreview] = useState<string | null>(null);

  useEffect(() => {
    if (!info?.entry || !host.current) return;
    const el = host.current;
    let cleanup: void | (() => void);
    let cancelled = false;
    setState('loading');
    import(/* @vite-ignore */ info.entry)
      .then(async (mod: PluginModule) => {
        if (cancelled) return;
        cleanup = await mod.mount(el, {
          api: `${API}/plugins/${info.name}`,
          appApi: API,
          path,
          lang: i18n.language,
          navigate: (to) => void navigate(`/x/${info.name}/${to.replace(/^\/+/, '')}`),
          showProduct: (route) => setPreview(`/plugins/${info.name}/${route.replace(/^\/+/, '')}`),
        } satisfies MountOptions);
        if (cancelled) cleanup?.();
        else setState('ready');
      })
      .catch((e: unknown) => {
        console.error(`Plugin ${info.name} failed`, e);
        if (!cancelled) setState('failed');
      });
    return () => {
      cancelled = true;
      cleanup?.();
      el.replaceChildren();
    };
  }, [info?.entry, info?.name, path, i18n.language, navigate]);

  if (!info)
    return plugins.loaded ? (
      <p className="text-muted-foreground">{t('plugin.missing')}</p>
    ) : (
      <PageSpinner />
    );
  return (
    <>
      {state === 'loading' && <PageSpinner />}
      {state === 'failed' && (
        <p role="alert" className="text-muted-foreground">
          {t('plugin.failed')}
        </p>
      )}
      <div ref={host} data-plugin={info.name} />
      <ProductPreview path={preview} onClose={() => setPreview(null)} />
    </>
  );
}

/** A product from a plugin route in the app's own product view, without actions. */
function ProductPreview({ path, onClose }: { path: string | null; onClose: () => void }) {
  const q = useQuery({
    queryKey: ['plugin-product', path],
    queryFn: () => api.pluginGet<ProductDetail>(path!),
    enabled: Boolean(path),
  });
  return (
    <Dialog open={Boolean(path)} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[92dvh] w-[calc(100vw-1rem)] max-w-4xl gap-0 overflow-y-auto p-0 sm:max-w-4xl">
        <DialogTitle className="sr-only">{q.data?.name ?? 'Product'}</DialogTitle>
        <DialogDescription className="sr-only">{q.data?.brand ?? ''}</DialogDescription>
        {q.isPending ? (
          <PageSpinner />
        ) : q.isError ? (
          <ErrorState error={q.error} />
        ) : (
          <ProductView product={q.data} variant="dialog" readOnly />
        )}
      </DialogContent>
    </Dialog>
  );
}
