import type { Cents } from '../money';
import {
  DAY,
  allTimeLow,
  medianBetween,
  minBetween,
  payPrice,
  pointAt,
  trackedDays,
  type PricePoint,
} from './history';

export type DealLabel = 'topdeal' | 'good' | 'normal' | 'expensive' | 'insufficient_history';

export interface ProductVerdict {
  label: DealLabel;
  currentLowest: Cents | null;
  currentStore: string | null;
  low30: Cents | null;
  median90: Cents | null;
  allTimeLow: Cents | null;
  trackedDays: number;
  /**
   * Fewer than 30 days of history: the label is a first impression from the other shops and the few
   * days seen so far ("voorzichtig positief"), not yet a verdict on the price history.
   */
  provisional: boolean;
}

/** Days of history before the label stops being provisional. */
export const FULL_VERDICT_DAYS = 30;

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export interface ListingSeries {
  storeName: string;
  points: PricePoint[];
  /**
   * Store preference (ADR-013): this listing only counts as cheapest when it beats the others by this
   * percentage, e.g. Amazon with 5%. Reported prices stay real.
   */
  preferencePenaltyPct?: number;
}

const effective = (price: Cents, l: ListingSeries) =>
  price * (1 + (l.preferencePenaltyPct ?? 0) / 100);

/** Lowest pay price across listings per day: the "laagste prijs" series shown in charts. */
export function lowestSeries(listings: ListingSeries[], from: Date, to: Date): PricePoint[] {
  const out: PricePoint[] = [];
  let prev: Cents | null = null;
  // Daily steps, plus `to` itself: otherwise a price from the last hours (a fresh read or one the
  // user entered) only shows up a day later, while "lowest now" already uses it.
  const times: number[] = [];
  for (let t = from.getTime(); t <= to.getTime(); t += DAY) times.push(t);
  if (times.at(-1) !== to.getTime()) times.push(to.getTime());
  for (const t of times) {
    let low: Cents | null = null;
    let lowEff = Infinity;
    for (const l of listings) {
      const p = pointAt(l.points, new Date(t));
      if (p && p.inStock !== false && effective(payPrice(p), l) < lowEff) {
        lowEff = effective(payPrice(p), l);
        low = payPrice(p);
      }
    }
    if (low !== null && low !== prev) {
      out.push({ at: new Date(t), priceCents: low });
      prev = low;
    }
  }
  return out;
}

export function productVerdict(listings: ListingSeries[], now: Date): ProductVerdict {
  let currentLowest: Cents | null = null;
  let currentStore: string | null = null;
  let bestEff = Infinity;
  for (const l of listings) {
    const p = pointAt(l.points, now);
    if (!p || p.inStock === false) continue;
    const price = payPrice(p);
    if (effective(price, l) < bestEff) {
      bestEff = effective(price, l);
      currentLowest = price;
      currentStore = l.storeName;
    }
  }
  const first = Math.min(
    ...listings.flatMap((l) => l.points.map((p) => p.at.getTime())),
    now.getTime(),
  );
  const series = lowestSeries(listings, new Date(first), now);
  const days = trackedDays(series, now);
  const low30 = minBetween(series, new Date(now.getTime() - 30 * DAY), now);
  const median90 = medianBetween(series, new Date(now.getTime() - 90 * DAY), now);
  const atl = allTimeLow(series);

  let label: DealLabel = 'insufficient_history';
  let provisional = false;
  if (currentLowest !== null && days >= FULL_VERDICT_DAYS && median90 !== null && atl !== null) {
    if (currentLowest <= atl) label = 'topdeal';
    else if (currentLowest < median90) label = 'good';
    else if (currentLowest > median90 * 1.05) label = 'expensive';
    else label = 'normal';
  } else if (currentLowest !== null) {
    // A first impression: compare with what the other shops ask now and with the days seen so far.
    const prices = listings
      .map((l) => pointAt(l.points, now))
      .filter((p): p is PricePoint => Boolean(p && p.inStock !== false))
      .map(payPrice);
    const seen = series.map((p) => p.priceCents);
    const comparable = prices.length >= 2 || days >= 7;
    if (comparable) {
      provisional = true;
      const shops = prices.length >= 2 ? median(prices) : null;
      const sofar = median(seen.length ? seen : [currentLowest]);
      const lowestSoFar = Math.min(...seen, currentLowest);
      if (
        (shops !== null && currentLowest < shops * 0.95) ||
        (days >= 7 && currentLowest <= lowestSoFar && currentLowest < sofar)
      )
        label = 'good';
      else if (currentLowest > sofar * 1.05) label = 'expensive';
      else label = 'normal';
    }
  }
  return {
    provisional,
    label,
    currentLowest,
    currentStore,
    low30,
    median90,
    allTimeLow: atl,
    trackedDays: days,
  };
}
