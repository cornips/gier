// API shapes returned by apps/server. Kept by hand so the web build stays free of server deps.
import type {
  DealLabel,
  Finding,
  Fingerprint,
  ProductVerdict,
  Promotion,
} from '@gier/core/browser';

export type { DealLabel, Finding, Fingerprint, Promotion };
export type Trust = 'trusted' | 'doubt' | 'blocked';
export type BudgetTier = 'none' | 'frugal' | 'normal' | 'generous';
export type AdviceMode = 'auto' | 'on_request' | 'off';
export type AlertKind =
  | 'below'
  | 'above'
  | 'any_change'
  | 'drop_percent'
  | 'all_time_low'
  | 'back_in_stock'
  | 'new_store'
  | 'fake_discount';

export interface Health {
  ok: boolean;
  version: string;
  /** Commit the server image was built from, when known. */
  commit: string | null;
  features: Record<
    'searxng' | 'brave' | 'ai' | 'browserRun' | 'push' | 'telegram' | 'ntfy' | 'homeAssistant',
    boolean
  >;
}

export interface ProductSummary {
  id: number;
  name: string;
  brand: string | null;
  category: string | null;
  imageUrl: string | null;
  compareUnit: 'piece' | 'per100';
  storesCount: number;
  lowestCents: number | null;
  lowestStore: string | null;
  startCents: number | null;
  deltaPct: number | null;
  label: DealLabel;
  /** Under 30 days of history: a cautious first impression. */
  labelProvisional?: boolean;
  allTimeLow: number | null;
  fakeDiscounts: number;
  sparkline: number[];
  alerts: { kind: AlertKind; thresholdCents: number | null }[];
  trackedSince: string;
  lastCheckedAt: number | null;
}

export interface ListingView {
  id: number;
  url: string;
  title: string | null;
  storeId: number;
  storeName: string;
  storeTrust: Trust;
  packCount: number;
  followedAutomatically: boolean;
  priceCents: number | null;
  unitPriceCents: number | null;
  shippingCents: number | null;
  inStock: boolean | null;
  referenceCents: number | null;
  referenceType: string | null;
  claimedDiscountPct: number | null;
  dealLabel: string | null;
  /** The multi-buy promotion behind unitPriceCents, and a card-only one that would be cheaper. */
  promotion: Promotion | null;
  cardPromotion: { promotion: Promotion; unitCents: number } | null;
  regularUnitCents: number | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  /** The current price was typed in by a user (the shop blocks Gier). */
  manualPrice?: boolean;
  findings: Finding[];
}

export interface AlertRule {
  id: number;
  productId: number;
  kind: AlertKind;
  thresholdCents: number | null;
  percent: number | null;
  active: boolean;
}

export interface ProductDetail extends ProductSummary {
  /** Store pages that are switched off; switching one on brings it back into `listings`. */
  inactiveListings: {
    id: number;
    url: string;
    title: string | null;
    storeName: string;
    lastError: string | null;
  }[];
  fingerprint: Fingerprint;
  gtin: string | null;
  notes: string | null;
  targetPriceCents: number | null;
  aiBudgetTier: BudgetTier;
  adviceMode: AdviceMode;
  verdict: ProductVerdict;
  lowestSeries: { at: string; cents: number }[];
  storeSeries: { storeName: string; points: { at: string; cents: number }[] }[];
  listings: ListingView[];
  changes: { at: string; storeName: string; fromCents: number; toCents: number }[];
  alertRules: AlertRule[];
  advice: { text: string; createdAt: string } | null;
  aiCost: { calls: number; eur: number; inputTokens: number; outputTokens: number };
}

export interface FingerprintProposal {
  source: 'ai' | 'rules';
  search: string;
  name: string;
  category: string | null;
  /** Other sizes or packs of the same product line, e.g. { label: '50 ml', quantity: '50 ml' }. */
  variants: { label: string; quantity: string }[];
  costEur: number;
  fingerprint: Fingerprint;
  learned: { term: string; category: string | null; count: number }[];
  alwaysExcluded: string[];
  aiUnavailable?: string;
  /** Picture to confirm "is this the product?", with the page it came from. */
  reference?: { imageUrl: string; source: string } | null;
  /** Products Gier already follows for someone that match (ADR-017); follow with the token. */
  existing?: ExistingProduct[];
}

export interface ExistingProduct {
  id: number;
  name: string;
  imageUrl: string | null;
  following: boolean;
  token: string;
}

export interface Me {
  email: string | null;
  accounts: boolean;
}

/** A field of a plugin form; every text is a translation key. */
export type PluginFormField =
  | {
      name: string;
      type: 'choice';
      label: string;
      options: { value: string; label: string }[];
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

/** An action of a plugin on a fixed place in the app, opening a small form (docs/plugins.md). */
export interface PluginActionInfo {
  id: string;
  place: 'app.info';
  label: string;
  icon: string;
  form: {
    title: string;
    description?: string;
    note?: string;
    submit: string;
    success: string;
    error: string;
    errors?: Record<string, string>;
    fields: PluginFormField[];
    context?: boolean;
    /** API path that receives the form, e.g. "/plugins/<name>/contact". */
    post: string;
  };
}

/** What a plugin adds to the app for the signed-in person (docs/plugins.md). */
export interface PluginInfo {
  name: string;
  nav: {
    path: string;
    label: Record<string, string>;
    icon: string;
    /** Built-in screen this one takes the place of: "stores" or "costs". */
    replaces?: string;
  }[];
  /** URL of the ES module that renders the plugin's screens; null = no screens. */
  entry: string | null;
  /** Places in the app where the plugin adds something (see PluginSlot). */
  slots: string[];
  /** Actions with a small form, rendered by the app (see PluginActionDialog). */
  actions: PluginActionInfo[];
  messages: Record<string, Record<string, string>>;
}

export interface DiscoveryCandidate {
  url: string;
  storeName: string;
  domain: string | null;
  title: string | null;
  priceCents: number | null;
  unitPriceCents: number | null;
  shippingCents: number | null;
  packCount: number;
  match: 'match' | 'doubt' | 'reject';
  matchReasons: string[];
  trust: 'trusted' | 'doubt' | 'excluded';
  trustReasons: string[];
  followed: boolean;
  imageUrl?: string | null;
  promotion?: Promotion | null;
  promoUnitCents?: number | null;
  cardPromotion?: Promotion | null;
  cardUnitCents?: number | null;
}

export interface DiscoveryStats {
  searches?: number;
  storeSearches?: number;
  results?: number;
  read?: number;
  priced?: number;
  matched?: number;
  doubt?: number;
  followed?: number;
  unread?: { url: string; domain: string | null; reason: string }[];
}

export interface DiscoveryRun {
  id: number;
  productId: number | null;
  query: string;
  status: 'running' | 'done' | 'failed';
  stage: 'search' | 'extract' | 'match' | 'trust' | 'done';
  stats: DiscoveryStats | null;
  candidates: DiscoveryCandidate[] | null;
  error: string | null;
}

export interface StoreRow {
  id: number;
  name: string;
  domain: string | null;
  category: string;
  trust: Trust;
  origin: 'fixed' | 'learned' | 'manual';
  isFixed: boolean;
  extraction: string;
  requiresLogin: boolean;
  hasSession: boolean;
  failCount: number;
  needsResearch: boolean;
  domainAgeDays: number | null;
  products: number;
  /** A membership in place of a loyalty card, such as bol Select. */
  membership?: { name: string; freeShipping?: boolean } | null;
  rules: Record<string, unknown> | null;
}

export interface NotificationRow {
  id: number;
  productId: number | null;
  kind: 'deal' | 'fake' | 'store' | 'warning' | 'advice' | 'digest' | 'login';
  title: string;
  body: string;
  deliveredVia: string[] | null;
  readAt: string | null;
  createdAt: string;
}

export interface Costs {
  month: string;
  /** The month shown is the current one (budgets apply). */
  current: boolean;
  /** Months with costs, oldest first, up to this month (YYYY-MM). */
  months: string[];
  /** Brave Search API is set up (or cost something that month). */
  brave: boolean;
  /** With accounts the budget is shared; other people's products are one row without names. */
  accounts?: boolean;
  aiEur: number;
  /** What your own requests cost this month. */
  mineEur?: number;
  braveUsd: number;
  perProduct: {
    productId: number | null;
    name: string | null;
    tier: BudgetTier | null;
    adviceMode: AdviceMode | null;
    calls: number;
    advice: number;
    inputTokens: number;
    outputTokens: number;
    eur: number;
    /** Since the product was added. */
    totalEur: number;
  }[];
  searches: { provider: string; n: number; usd: number }[];
  rules: {
    autoAdviceMaxEur: number;
    tierCapsEur: Record<BudgetTier, number>;
    globalCapEur: number;
    braveCapUsd: number;
  };
}

export interface Handoff {
  id: string;
  storeId: number;
  status: 'waiting' | 'done' | 'failed' | 'expired' | 'cancelled';
  liveViewUrl?: string;
  error?: string;
}

export interface TelegramStatus {
  /** relay = the shared Gier bot, each user links their own chat; off = no Telegram. */
  mode: 'relay' | 'off';
  links: { id: string; createdAt: string }[];
}
