import { useTranslation } from 'react-i18next';
import {
  ArrowDownRight,
  ArrowUpRight,
  Flame,
  Hourglass,
  Minus,
  ShieldAlert,
  ThumbsDown,
  ThumbsUp,
  type LucideIcon,
} from 'lucide-react';
import type { DealLabel } from '@/lib/types';
import { pct } from '@/lib/format';
import { cn } from '@/lib/utils';

const LABEL_STYLE: Record<DealLabel, string> = {
  topdeal: 'bg-prey text-prey-foreground border-transparent',
  good: 'bg-prey/35 text-foreground border-transparent',
  normal: 'bg-secondary text-secondary-foreground border-transparent',
  expensive: 'bg-rise text-rise-foreground border-transparent',
  insufficient_history: 'border-dashed text-muted-foreground',
};

/** Positive, neutral or negative at a glance; the text always goes along for screen readers. */
const LABEL_ICON: Record<DealLabel, LucideIcon> = {
  topdeal: Flame,
  good: ThumbsUp,
  normal: Minus,
  expensive: ThumbsDown,
  insufficient_history: Hourglass,
};

/**
 * The deal label: an icon plus text, or only the icon (`compact`, for the overview). A provisional
 * one (under 30 days of history) gets a dashed outline and reads "Voorzichtig positief" and the
 * like, so it is never mistaken for a verdict on the full price history.
 */
export function LabelBadge({
  label,
  provisional,
  compact,
  className,
}: {
  label: DealLabel;
  provisional?: boolean;
  compact?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const cautious = provisional && label !== 'insufficient_history';
  const text = cautious ? t(`label.provisional.${label}`) : t(`label.${label}`);
  const Icon = LABEL_ICON[label];
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center rounded-full border font-semibold whitespace-nowrap',
        compact ? 'size-7 justify-center' : 'gap-1 px-2.5 py-0.5 text-xs',
        LABEL_STYLE[label],
        cautious && 'border-dashed border-foreground/45',
        compact && cautious && 'border-2',
        className,
      )}
      role={compact ? 'img' : undefined}
      aria-label={compact ? text : undefined}
      title={compact ? (cautious ? `${text}. ${t('label.provisionalHint')}` : text) : undefined}
    >
      <Icon className={compact ? 'size-3.5' : 'size-3'} aria-hidden />
      {!compact && text}
    </span>
  );
}

/** Drops and rises differ by arrow, colour and wording, never colour alone. */
export function Delta({ value, className }: { value: number | null; className?: string }) {
  const { t } = useTranslation();
  if (value == null || value === 0)
    return (
      <span className={cn('text-sm text-muted-foreground', className)}>{t('overview.flat')}</span>
    );
  const down = value < 0;
  const Icon = down ? ArrowDownRight : ArrowUpRight;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-sm font-semibold tabular',
        down ? 'bg-prey/60 text-prey-foreground' : 'bg-rise text-rise-foreground',
        className,
      )}
    >
      <Icon className="size-3.5" aria-hidden />
      {t('overview.sinceTracking', { pct: pct(value) })}
    </span>
  );
}

export function FakeBadge({ count }: { count: number }) {
  const { t } = useTranslation();
  if (!count) return null;
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-rise px-2.5 py-0.5 text-xs font-semibold text-rise-foreground">
      <ShieldAlert className="size-3.5" aria-hidden />
      {t('overview.fake')} · {count}
    </span>
  );
}

export function Sparkline({ values, className }: { values: number[]; className?: string }) {
  if (values.length < 2) return <div className={cn('h-10', className)} aria-hidden />;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const w = 120;
  const h = 40;
  const pts = values.map(
    (v, i) => [(i / (values.length - 1)) * w, h - 4 - ((v - min) / span) * (h - 8)] as const,
  );
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
  const last = pts[pts.length - 1]!;
  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      className={cn('h-10 w-full overflow-visible', className)}
      aria-hidden
    >
      <path d={`${d} L${w} ${h} L0 ${h} Z`} className="fill-prey/25" />
      <path
        d={d}
        fill="none"
        className="stroke-foreground"
        strokeWidth="1.75"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <circle cx={last[0]} cy={last[1]} r="3" className="fill-foreground" />
    </svg>
  );
}
