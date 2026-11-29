import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import { PageSpinner } from '@/components/States';
import { API } from '@/lib/api';
import { usePlugins } from '@/lib/plugins';

interface PluginModule {
  mount: (
    el: HTMLElement,
    opts: { api: string; path: string; lang: string; navigate: (to: string) => void },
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
          path,
          lang: i18n.language,
          navigate: (to) => void navigate(`/x/${info.name}/${to.replace(/^\/+/, '')}`),
        });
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
    </>
  );
}
