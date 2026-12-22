import { and, avg, eq, gte, sql } from 'drizzle-orm';
import {
  canSpend,
  costUsd,
  estimateTokens,
  MAX_PROMPT_TOKENS,
  parseQuantity,
  type BudgetTier,
  type Fingerprint,
} from '@gier/core';
import { aiCalls, products } from '@gier/db';
import { hooksOf, type Ctx } from '../context';
import { eurPerUsd } from './fx';
import { languageName, type Language } from '../i18n';
import { currentUserId } from './users';

export type AiPurpose = 'fingerprint' | 'match' | 'extract' | 'advice';

/** Why an AI call did not run. A plugin that declines a call (docs/plugins.md) gives its own code. */
export type AiReason =
  'no_key' | 'tier_none' | 'product_cap' | 'global_cap' | 'too_long' | (string & {});

export class AiUnavailable extends Error {
  constructor(public readonly reason: AiReason) {
    super(`AI unavailable: ${reason}`);
  }
}

const monthStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

export function spentThisMonthEur(ctx: Ctx, productId?: number | null): number {
  const where = productId
    ? and(gte(aiCalls.createdAt, monthStart(ctx.now())), eq(aiCalls.productId, productId))
    : gte(aiCalls.createdAt, monthStart(ctx.now()));
  return (
    ctx.db
      .select({ t: sql<number>`coalesce(sum(${aiCalls.costEur}), 0)` })
      .from(aiCalls)
      .where(where)
      .get()?.t ?? 0
  );
}

export function averageAdviceCostEur(ctx: Ctx, productId: number): number | null {
  const row = ctx.db
    .select({ a: avg(aiCalls.costEur) })
    .from(aiCalls)
    .where(and(eq(aiCalls.productId, productId), eq(aiCalls.purpose, 'advice')))
    .get();
  return row?.a == null ? null : Number(row.a);
}

interface CallOptions {
  productId: number | null;
  purpose: AiPurpose;
  system: string;
  prompt: string;
  /** Room for the visible answer. Thinking gets extra room on top, see THINKING_ROOM. */
  maxTokens: number;
  /** JSON schema for structured output; the reply is then guaranteed to be valid JSON. */
  schema?: Record<string, unknown>;
}

/**
 * Claude 5-generation models think before answering (adaptive thinking) and those tokens count towards
 * max_tokens. A tight limit can end the reply after the thinking, without any text. Low effort keeps
 * thinking short; this headroom covers what remains. Older models ignore neither, so only send effort
 * where it is supported.
 */
const THINKING_ROOM = 1024;
const supportsEffort = (model: string) => /claude-(haiku|sonnet|opus)-5/.test(model);

/**
 * Calls the Anthropic Messages API with budget checks before the call and a cost log after it (ADR-009).
 */
export async function callClaude(
  ctx: Ctx,
  o: CallOptions,
): Promise<{ text: string; costEur: number; callId: number }> {
  const { env } = ctx;
  if (!env.ANTHROPIC_API_KEY) throw new AiUnavailable('no_key');
  const inTokens = estimateTokens(o.system + o.prompt);
  if (inTokens > MAX_PROMPT_TOKENS) throw new AiUnavailable('too_long');

  const rate = await eurPerUsd(ctx);
  const tier: BudgetTier = o.productId
    ? (ctx.db
        .select({ t: products.aiBudgetTier })
        .from(products)
        .where(eq(products.id, o.productId))
        .get()?.t ?? 'frugal')
    : 'frugal';
  const thinks = supportsEffort(env.ANTHROPIC_MODEL);
  const maxTokens = o.maxTokens + (thinks ? THINKING_ROOM : 0);
  const estimate = costUsd(env.ANTHROPIC_MODEL, inTokens, maxTokens) * rate;
  const decision = canSpend(
    {
      tier,
      productSpentThisMonthEur: o.productId ? spentThisMonthEur(ctx, o.productId) : 0,
      globalSpentThisMonthEur: spentThisMonthEur(ctx),
      globalCapEur: env.AI_MONTHLY_CAP_EUR,
    },
    estimate,
  );
  if (!decision.allowed) throw new AiUnavailable(decision.reason);
  const allowed = await hooksOf(ctx).apply('ai.allow', true, {
    userId: currentUserId(),
    productId: o.productId,
    purpose: o.purpose,
    estimateEur: estimate,
  });
  if (allowed !== true) throw new AiUnavailable(allowed || 'declined');

  const res = await ctx.http('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: env.ANTHROPIC_MODEL,
      max_tokens: maxTokens,
      system: o.system,
      messages: [{ role: 'user', content: o.prompt }],
      ...(thinks || o.schema
        ? {
            output_config: {
              ...(thinks ? { effort: 'low' } : {}),
              ...(o.schema ? { format: { type: 'json_schema', schema: o.schema } } : {}),
            },
          }
        : {}),
    }),
  });
  if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = (await res.json()) as {
    content: { type: string; text?: string }[];
    stop_reason?: string;
    usage: { input_tokens: number; output_tokens: number };
  };
  const usd = costUsd(env.ANTHROPIC_MODEL, data.usage.input_tokens, data.usage.output_tokens);
  const costEur = Math.round(usd * rate * 1_000_000) / 1_000_000;
  const [row] = ctx.db
    .insert(aiCalls)
    .values({
      userId: currentUserId(),
      productId: o.productId,
      purpose: o.purpose,
      model: env.ANTHROPIC_MODEL,
      inputTokens: data.usage.input_tokens,
      outputTokens: data.usage.output_tokens,
      costUsd: usd,
      costEur,
    })
    .returning({ id: aiCalls.id })
    .all();
  void hooksOf(ctx).emit('ai.completed', {
    callId: row!.id,
    userId: currentUserId(),
    productId: o.productId,
    purpose: o.purpose,
    costEur,
  });
  // Replies can start with thinking blocks: pick text blocks by type.
  const text = data.content
    .filter((c) => c.type === 'text')
    .map((c) => c.text ?? '')
    .join('');
  if (data.stop_reason === 'refusal') throw new Error('AI declined the request');
  if (!text.trim())
    throw new Error(
      data.stop_reason === 'max_tokens' ? 'AI reply cut off before any text' : 'Empty AI reply',
    );
  return { text, costEur, callId: row!.id };
}

/** Pulls the first JSON object or array out of a model reply. */
export function parseJson<T>(text: string): T {
  const start = text.search(/[[{]/);
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  if (start < 0 || end < start) throw new Error('No JSON in model reply');
  return JSON.parse(text.slice(start, end + 1)) as T;
}

export interface FingerprintProposal {
  fingerprint: Fingerprint;
  name: string;
  category: string | null;
  variants: { label: string; quantity: string }[];
}

const VARIETY_RULE = `"variety" is what sets this exact product apart from others in the same line: the scent, flavour, colour,
strength or version as shops write it, such as "Extra Fresh". Leave it out of "line". Null when the user
did not name one; never a size, pack or product type.`;

const FINGERPRINT_SYSTEM = `You help a price tracker understand exactly which physical product a user means.
Shops are mostly Dutch, so titles may be in Dutch.
Reply with JSON only, no prose. Schema:
{"name": string, "brand": string|null, "line": string|null, "form": string|null, "variety": string|null,
 "size": string|null,
 "gtin": string|null, "model": string|null, "category": string|null,
 "variants": [{"label": string, "quantity": string}]}
"size" is the content per item such as "150 ml" or "1 kg", null for non-consumables.
${VARIETY_RULE}
"variants" lists other sizes or packs that exist for the same product line (max 5).
"category" is a short lowercase English shop category such as "personal care", "audio", "kitchen".`;

const nullableString = { type: ['string', 'null'] };
const FINGERPRINT_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    brand: nullableString,
    line: nullableString,
    form: nullableString,
    variety: nullableString,
    size: nullableString,
    gtin: nullableString,
    model: nullableString,
    category: nullableString,
    variants: {
      type: 'array',
      items: {
        type: 'object',
        properties: { label: { type: 'string' }, quantity: { type: 'string' } },
        required: ['label', 'quantity'],
        additionalProperties: false,
      },
    },
  },
  required: [
    'name',
    'brand',
    'line',
    'form',
    'variety',
    'size',
    'gtin',
    'model',
    'category',
    'variants',
  ],
  additionalProperties: false,
};

export async function proposeFingerprint(
  ctx: Ctx,
  query: string,
  hits: { title: string; snippet: string }[],
): Promise<FingerprintProposal & { costEur: number }> {
  const prompt = `User search: "${query}"\n\nTop search results:\n${hits
    .slice(0, 12)
    .map((h, i) => `${i + 1}. ${h.title} — ${h.snippet.slice(0, 160)}`)
    .join('\n')}`;
  const { text, costEur } = await callClaude(ctx, {
    productId: null,
    purpose: 'fingerprint',
    system: FINGERPRINT_SYSTEM,
    prompt,
    maxTokens: 500,
    schema: FINGERPRINT_SCHEMA,
  });
  const r = parseJson<{
    name: string;
    brand: string | null;
    line: string | null;
    form: string | null;
    variety?: string | null;
    size: string | null;
    gtin: string | null;
    model: string | null;
    category: string | null;
    variants?: { label: string; quantity: string }[];
  }>(text);
  const q = r.size ? parseQuantity(r.size) : null;
  const locked: Fingerprint['locked'] = [];
  if (r.brand) locked.push('brand');
  if (r.line) locked.push('line');
  if (r.variety) locked.push('variety');
  if (q && q.unit !== 'piece') locked.push('quantity');
  if (r.model) locked.push('model');
  return {
    name: r.name,
    category: r.category,
    variants: (r.variants ?? [])
      .filter((v) => v && typeof v.label === 'string' && typeof v.quantity === 'string')
      .slice(0, 5),
    costEur,
    fingerprint: {
      title: r.name,
      brand: r.brand,
      line: r.line,
      form: r.form,
      variety: r.variety ?? null,
      quantity: q && q.unit !== 'piece' ? { ...q, packCount: 1 } : null,
      gtin: r.gtin,
      model: r.model,
      locked,
      allowMultipack: true,
      compareUnit: 'piece',
      exclude: [],
    },
  };
}

/**
 * The variety of a product from before Gier kept it, so searches and matches use it from now on.
 * A small call, once per product.
 */
export async function proposeVariety(
  ctx: Ctx,
  productId: number,
  fp: Fingerprint,
): Promise<string | null> {
  const { text } = await callClaude(ctx, {
    productId,
    purpose: 'fingerprint',
    system: `You help a price tracker understand exactly which product a user follows.
Reply with JSON only: {"variety": string|null}
${VARIETY_RULE}`,
    prompt: `Product: ${fp.title}\nBrand: ${fp.brand ?? 'unknown'}\nLine: ${fp.line ?? 'unknown'}`,
    maxTokens: 60,
    schema: {
      type: 'object',
      properties: { variety: nullableString },
      required: ['variety'],
      additionalProperties: false,
    },
  });
  return parseJson<{ variety?: string | null }>(text).variety?.trim() || null;
}

const MATCH_SYSTEM = `You decide whether shop listings are the exact product a user wants.
Reply with JSON only: {"verdicts": [{"i": number, "same": boolean, "reason": string}]} with one verdict per
listing, where reason is max 8 English words.
Different size, variant, colour line, bundle with extra items, refurbished or used means not the same.
A multipack of the exact same item counts as the same.`;

const MATCH_SCHEMA = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          i: { type: 'integer' },
          same: { type: 'boolean' },
          reason: { type: 'string' },
        },
        required: ['i', 'same', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['verdicts'],
  additionalProperties: false,
};

export async function judgeDoubtfulMatches(
  ctx: Ctx,
  productId: number | null,
  fp: Fingerprint,
  titles: string[],
): Promise<{ same: boolean; reason: string }[]> {
  const prompt = `Wanted: ${fp.title}${fp.quantity ? ` (${fp.quantity.amount} ${fp.quantity.unit})` : ''}\nListings:\n${titles
    .map((t, i) => `${i}. ${t}`)
    .join('\n')}`;
  const { text } = await callClaude(ctx, {
    productId,
    purpose: 'match',
    system: MATCH_SYSTEM,
    prompt,
    maxTokens: 60 + titles.length * 30,
    schema: MATCH_SCHEMA,
  });
  const parsed = parseJson<
    | { verdicts?: { i: number; same: boolean; reason: string }[] }
    | { i: number; same: boolean; reason: string }[]
  >(text);
  const rows = Array.isArray(parsed) ? parsed : (parsed.verdicts ?? []);
  return titles.map((_, i) => {
    const r = rows.find((x) => x.i === i);
    return { same: r?.same ?? false, reason: r?.reason ?? 'no verdict' };
  });
}

const adviceSystem = (lang: string) =>
  `You write the buying advice of Gier, a price tracker. Write in ${lang}, at most 3 short sentences.
Say whether buying now or waiting is wise and why, based only on the given price history and checks.
Do not state future prices as fact. Mention fake discounts if the checks contain them. No list, no greeting.`;

export async function writeAdvice(ctx: Ctx, productId: number, summary: string, lang: Language) {
  return callClaude(ctx, {
    productId,
    purpose: 'advice',
    system: adviceSystem(languageName(lang)),
    prompt: summary,
    maxTokens: 220,
  });
}
