import { useState } from 'react';
import { Link } from 'react-router';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { api } from '@/lib/api';
import type { Costs } from '@/lib/types';
import { date, euroPrecise } from '@/lib/format';
import { locale } from '@/i18n';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ErrorState, PageSpinner } from '@/components/States';

const num = (n: number) => new Intl.NumberFormat(locale()).format(n);
type Row = Costs['perProduct'][number];

export default function CostsPage() {
  const { t } = useTranslation();
  const [month, setMonth] = useState<string | undefined>();
  const [open, setOpen] = useState<Row | null>(null);
  const q = useQuery({
    queryKey: ['costs', month ?? 'current'],
    queryFn: () => api.costs(month),
    placeholderData: keepPreviousData,
  });
  if (q.isPending) return <PageSpinner />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const c = q.data;
  const monthName = (
    m: string,
    opts: Intl.DateTimeFormatOptions = { month: 'long', year: 'numeric' },
  ) => date(`${m}-01T12:00:00Z`, opts);
  const i = c.months.indexOf(c.month);
  const prev = i > 0 ? c.months[i - 1] : undefined;
  const next = i >= 0 && i < c.months.length - 1 ? c.months[i + 1] : undefined;
  const share = Math.min(100, (c.aiEur / c.rules.globalCapEur) * 100);
  const braveShare = c.rules.braveCapUsd
    ? Math.min(100, (c.braveUsd / c.rules.braveCapUsd) * 100)
    : 0;
  const rowName = (r: Row) => r.name ?? t(c.accounts ? 'costs.generalShared' : 'costs.general');

  return (
    <div className="grid grid-cols-1 gap-6">
      <header className="grid gap-3">
        <h1 className="font-display text-3xl font-extrabold tracking-tight">{t('costs.title')}</h1>
        <p className="max-w-2xl text-muted-foreground">{t('costs.intro')}</p>
        <nav className="flex items-center gap-2" aria-label={t('costs.title')}>
          <Button
            variant="outline"
            size="icon"
            disabled={!prev}
            onClick={() => setMonth(prev)}
            aria-label={t('costs.prev')}
          >
            <ChevronLeft className="size-4" />
          </Button>
          <p className="min-w-40 text-center font-semibold capitalize" aria-live="polite">
            {monthName(c.month)}
          </p>
          <Button
            variant="outline"
            size="icon"
            disabled={!next}
            onClick={() => setMonth(next === c.months.at(-1) ? undefined : next)}
            aria-label={t('costs.next')}
          >
            <ChevronRight className="size-4" />
          </Button>
        </nav>
      </header>

      <section className={c.brave ? 'grid gap-4 md:grid-cols-3' : 'grid gap-4 md:grid-cols-2'}>
        <div className="rounded-2xl border-transparent bg-prey p-5 text-prey-foreground">
          <p className="text-sm opacity-75">{t('costs.total')}</p>
          <p className="font-display text-4xl font-extrabold tabular">{euroPrecise(c.aiEur)}</p>
          <Progress
            value={share}
            className="mt-3 bg-prey-foreground/15 [&>*]:bg-prey-foreground"
            aria-label={`${share.toFixed(0)}%`}
          />
          <p className="mt-1 text-xs opacity-75">
            {t('costs.ofBudget', { cap: euroPrecise(c.rules.globalCapEur) })}
            {c.accounts && c.mineEur != null && (
              <> · {t('costs.mine', { amount: euroPrecise(c.mineEur) })}</>
            )}
          </p>
        </div>
        {c.brave && (
          <div className="rounded-2xl border bg-card p-5">
            <p className="text-sm text-muted-foreground">{t('costs.brave')}</p>
            <p className="font-display text-4xl font-extrabold tabular">
              $ {c.braveUsd.toFixed(2)}
            </p>
            <Progress
              value={braveShare}
              className="mt-3"
              aria-label={`${braveShare.toFixed(0)}%`}
            />
            <p className="mt-1 text-xs text-muted-foreground">
              {t('costs.ofBudget', { cap: `$ ${c.rules.braveCapUsd.toFixed(2)}` })} ·{' '}
              {c.searches.map((s) => `${s.provider} ${s.n}×`).join(' · ') || 'SearXNG'}
            </p>
          </div>
        )}
        <div className="rounded-2xl border bg-card p-5">
          <p className="mb-2 text-sm font-semibold">{t('costs.rules')}</p>
          <ul className="grid gap-1.5 text-sm text-muted-foreground">
            <li>{t('costs.ruleAdvice', { max: euroPrecise(c.rules.autoAdviceMaxEur) })}</li>
            <li>{t('costs.ruleProduct')}</li>
            <li>{t('costs.ruleTotal', { cap: euroPrecise(c.rules.globalCapEur) })}</li>
          </ul>
        </div>
      </section>

      <section className="rounded-2xl border bg-card">
        {c.perProduct.length === 0 ? (
          <p className="p-6 text-sm text-muted-foreground">{t('costs.none')}</p>
        ) : (
          <table className="w-full table-fixed text-sm">
            <thead className="border-b text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-4 py-3 font-medium">{t('costs.product')}</th>
                <th className="w-24 px-2 py-3 text-right font-medium sm:w-32">
                  {c.current
                    ? t('costs.monthCol')
                    : t('costs.monthColPast', { month: monthName(c.month, { month: 'short' }) })}
                </th>
                <th className="w-20 py-3 pr-4 pl-2 text-right font-medium sm:w-28">
                  {t('costs.totalCol')}
                </th>
              </tr>
            </thead>
            <tbody>
              {c.perProduct.map((r) => {
                const cap = r.tier ? c.rules.tierCapsEur[r.tier] : null;
                return (
                  <tr
                    key={r.productId ?? 'none'}
                    className="cursor-pointer border-b last:border-0 hover:bg-accent/50"
                    onClick={() => setOpen(r)}
                  >
                    <td className="px-4 py-3">
                      <button
                        type="button"
                        className="line-clamp-2 text-left font-medium underline-offset-4 hover:underline"
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpen(r);
                        }}
                        aria-haspopup="dialog"
                      >
                        {rowName(r)}
                      </button>
                      <p className="text-xs text-muted-foreground">
                        {r.calls}× AI{r.tier ? ` · ${t(`wizard.tier.${r.tier}`)}` : ''}
                      </p>
                    </td>
                    <td className="px-2 py-3 text-right align-top font-semibold tabular">
                      {euroPrecise(r.eur)}
                      {cap && c.current ? (
                        <span className="block text-xs font-normal text-muted-foreground">
                          {t('costs.budgetLeft', { cap: euroPrecise(cap) })}
                        </span>
                      ) : null}
                    </td>
                    <td className="py-3 pr-4 pl-2 text-right align-top text-muted-foreground tabular">
                      {euroPrecise(r.totalEur)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <Dialog open={Boolean(open)} onOpenChange={(v) => !v && setOpen(null)}>
        <DialogContent>
          {open && (
            <>
              <DialogHeader>
                <DialogTitle>{t('costs.detailsFor', { product: rowName(open) })}</DialogTitle>
                <DialogDescription className="capitalize">{monthName(c.month)}</DialogDescription>
              </DialogHeader>
              <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 text-sm">
                <dt className="text-muted-foreground">
                  {t('costs.monthCost', { month: monthName(c.month, { month: 'long' }) })}
                </dt>
                <dd className="text-right font-semibold tabular">{euroPrecise(open.eur)}</dd>
                {open.tier && (
                  <>
                    <dt className="text-muted-foreground">{t('costs.tier')}</dt>
                    <dd className="text-right tabular">
                      {t(`wizard.tier.${open.tier}`)} ·{' '}
                      {euroPrecise(c.rules.tierCapsEur[open.tier])}
                    </dd>
                  </>
                )}
                <dt className="text-muted-foreground">{t('costs.totalCost')}</dt>
                <dd className="text-right tabular">{euroPrecise(open.totalEur)}</dd>
                <dt className="text-muted-foreground">{t('costs.calls')}</dt>
                <dd className="text-right tabular">{open.calls}</dd>
                <dt className="text-muted-foreground">{t('costs.adviceCalls')}</dt>
                <dd className="text-right tabular">{open.advice}</dd>
                <dt className="text-muted-foreground">{t('costs.tokens')}</dt>
                <dd className="text-right tabular">
                  {num(open.inputTokens)} / {num(open.outputTokens)}
                </dd>
                {open.adviceMode && (
                  <>
                    <dt className="text-muted-foreground">{t('costs.adviceMode')}</dt>
                    <dd className="text-right">{t(`detail.adviceMode.${open.adviceMode}`)}</dd>
                  </>
                )}
              </dl>
              {open.productId && (
                <Button asChild variant="outline" className="mt-2">
                  <Link to={`/p/${open.productId}`}>{t('costs.openProduct')}</Link>
                </Button>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
