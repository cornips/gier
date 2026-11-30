import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { api } from '@/lib/api';
import { BUILD_LABEL, COMMIT, hardRefresh } from '@/lib/build';
import { ACTION_ICONS, usePlugins } from '@/lib/plugins';
import type { PluginActionInfo } from '@/lib/types';
import { cn } from '@/lib/utils';

/**
 * Bottom of the menu and of Settings: actions that plugins put here (place "app.info") and the
 * version of this build. Tapping the version reloads everything from the server. A dot marks a newer
 * version on the server.
 */
export function AppInfo({
  className,
  onAction,
}: {
  className?: string;
  /** Opens an action's form; it lives in the shell so closing the menu does not close it. */
  onAction: (action: PluginActionInfo) => void;
}) {
  const { t } = useTranslation();
  const actions = usePlugins().flatMap((p) => p.actions.filter((a) => a.place === 'app.info'));
  const health = useQuery({ queryKey: ['health'], queryFn: api.health, staleTime: 5 * 60_000 });
  const serverCommit = health.data?.commit ?? null;
  const outdated = Boolean(COMMIT && serverCommit && COMMIT !== serverCommit);
  return (
    <div className={cn('grid gap-1 text-sm', className)}>
      {actions.map((a) => {
        const Icon = ACTION_ICONS[a.icon] ?? ACTION_ICONS.puzzle!;
        return (
          <button
            key={a.form.post + a.id}
            type="button"
            onClick={() => onAction(a)}
            className="flex items-center gap-3 rounded-lg px-3 py-3 text-left font-medium hover:bg-accent"
          >
            <Icon className="size-4" aria-hidden />
            {t(a.label)}
          </button>
        );
      })}
      <button
        type="button"
        onClick={() => void hardRefresh()}
        className="flex items-center gap-3 rounded-lg px-3 py-2 text-left text-xs text-muted-foreground hover:bg-accent"
        title={t('build.refreshHint')}
      >
        <RefreshCw className="size-3.5" aria-hidden />
        <span className="tabular">
          {t('build.version', { version: BUILD_LABEL })}
          {outdated && (
            <span className="ml-2 rounded bg-prey px-1.5 text-prey-foreground">
              {t('build.update')}
            </span>
          )}
        </span>
      </button>
    </div>
  );
}
