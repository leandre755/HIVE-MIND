import { z } from 'zod';
import {
  LATENCY_TIERS,
  LEVELS,
  MODALITIES,
  USAGES,
  type CatalogueModel,
  type CostTier,
} from './types.js';

/** `strictObject` : une propriété mal orthographiée doit écarter le modèle, pas passer inaperçue. */
const RoutingBlockSchema = z.strictObject({
  usages: z.array(z.enum(USAGES)).min(1),
  /** Score Artificial Analysis brut, recopié tel quel. */
  intelligence_index: z.number().positive(),
  deep_reasoning: z.boolean(),
  context_window: z.number().int().positive(),
  max_output_tokens: z.number().int().positive(),
  modalities: z.array(z.enum(MODALITIES)).min(1),
  latency_tier: z.enum(LATENCY_TIERS),
  instruction_following: z.enum(LEVELS),
  source: z.url(),
  verified_at: z.iso.date(),
});

const DeclaredModelSchema = z.object({ id: z.string(), routing: z.unknown() });
const PriceSchema = z.object({ input: z.number().min(0), output: z.number().min(0) });

const VALIDITY_DAYS = 180;
const DAY_MS = 86_400_000;

export interface CatalogueSource {
  /** Entrées `modeles` de toutes les familles. */
  readonly models: readonly unknown[];
  readonly prices: ReadonlyMap<string, unknown>;
  /** Meilleur score Artificial Analysis connu à la date de relevé. */
  readonly intelligence_reference: number;
  /** Fournie par l'appelant : le routeur ne lit pas l'horloge. */
  readonly today: Date;
}

export interface CatalogueNotice {
  readonly id: string;
  readonly reason: string;
}

export interface CatalogueBuild {
  readonly models: readonly CatalogueModel[];
  readonly rejected: readonly CatalogueNotice[];
  /** Modèles éligibles dont les données sont à relever de nouveau. */
  readonly outdated: readonly CatalogueNotice[];
}

type Reading = { model: CatalogueModel; verified_at: string } | { reason: string };

/** Prix mélangé en $/M jetons, trois jetons lus pour un jeton écrit. */
export function deriveCostTier(price: { input: number; output: number }): CostTier {
  const blended = (3 * price.input + price.output) / 4;
  if (blended < 0.2) return 'very_low';
  if (blended < 1) return 'low';
  return blended < 5 ? 'medium' : 'high';
}

function declaredBlocks(models: readonly unknown[]): Map<string, unknown[]> {
  const blocksById = new Map<string, unknown[]>();
  for (const raw of models) {
    const { data } = DeclaredModelSchema.safeParse(raw);
    if (data?.routing === undefined) continue;
    blocksById.set(data.id, [...(blocksById.get(data.id) ?? []), data.routing]);
  }
  return blocksById;
}

function readModel(id: string, blocks: readonly unknown[], source: CatalogueSource): Reading {
  if (blocks.length > 1) return { reason: 'bloc routing déclaré dans plusieurs familles' };
  const block = RoutingBlockSchema.safeParse(blocks[0]);
  if (!block.success) {
    const problems = block.error.issues.map(
      ({ path, message }) => `${path.join('.') || 'racine'} (${message})`,
    );
    return { reason: `bloc routing invalide : ${problems.join(', ')}` };
  }
  const price = PriceSchema.safeParse(source.prices.get(id));
  if (!price.success) return { reason: 'prix absent ou invalide dans pricing.json' };

  const { data } = block;
  return {
    verified_at: data.verified_at,
    model: {
      id,
      usages: data.usages,
      intelligence: Math.min(1, data.intelligence_index / source.intelligence_reference),
      deep_reasoning: data.deep_reasoning,
      context_window: data.context_window,
      max_output_tokens: data.max_output_tokens,
      modalities: data.modalities,
      latency_tier: data.latency_tier,
      cost_tier: deriveCostTier(price.data),
      instruction_following: data.instruction_following,
    },
  };
}

const daysSince = (date: string, today: Date): number =>
  Math.floor((today.getTime() - Date.parse(date)) / DAY_MS);

/** Une donnée absente ou invalide écarte le modèle du routage, jamais du reste du système. */
export function buildCatalogue(source: CatalogueSource): CatalogueBuild {
  const models: CatalogueModel[] = [];
  const rejected: CatalogueNotice[] = [];
  const outdated: CatalogueNotice[] = [];

  for (const [id, blocks] of declaredBlocks(source.models)) {
    const reading = readModel(id, blocks, source);
    if ('reason' in reading) {
      rejected.push({ id, reason: reading.reason });
      continue;
    }
    models.push(reading.model);
    if (daysSince(reading.verified_at, source.today) > VALIDITY_DAYS) {
      outdated.push({ id, reason: `données relevées le ${reading.verified_at}` });
    }
  }
  return { models, rejected, outdated };
}
