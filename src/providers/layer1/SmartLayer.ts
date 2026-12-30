/**
 * Layer 1 Smart Layer
 *
 * Implements a flat, sequential, deterministic fallback loop (zero recursion),
 * dual bounds (attempts and deadline, read from the recipe),
 * and an SSE stream lock (streamStarted) that prevents fallback once chunk output has begun.
 */

import {
  ExecutionLayer,
  ExecutionRequest,
  StreamChunk,
  setupAbortController,
} from '../layer0/ExecutionLayer.js';
import { getModelConfig, type ResolvedModelConfig } from '../layer0/ModelRegistry.js';
import {
  adaptParamsForTargetModel,
  toWireParams,
  type GenerationParams,
} from '../GenerationParams.js';
import { adapterRegistry } from '../adapters/registry.js';
import type { AdapterChatOptions, AdapterChatResult, ProviderAdapter } from '../types.js';
import { BudgetExceededError } from '../tokenBudget.js';
import { CredentialProvider, CredentialResolution } from './CredentialProvider.js';
import { ModelHealthRegistry } from './ModelHealthRegistry.js';
import { SpendingControl } from './SpendingControl.js';
import { isRateLimit, waitSecondsOf } from './rateLimit.js';
import { findResponseDefects, isEmptyResponse, type ResponseDefect } from './responseDefects.js';
import { ServiceRegistry, type ResolvedRecipe } from './ServiceRegistry.js';

export interface SmartExecutionRequest extends ExecutionRequest {
  serviceOrCategory?: string;
  modelId?: string;
  /** Tried in this exact order, instead of the recipe models sorted by health. */
  candidateModels?: readonly string[];
  /** Only the models of this family are tried. */
  requiredFamily?: string;
  /** The models of this family are tried first. The others keep their order. */
  preferredFamily?: string;
}

export interface SmartExecutionOptions {
  /** Can only tighten the recipe deadline. */
  deadlineMs?: number;
  /** Can only tighten the recipe attempt count. */
  maxAttempts?: number;
  signal?: AbortSignal;
  effectiveMaxTokens?: number;
}

export interface SmartExecuteResult {
  result: AdapterChatResult;
  usedModel: string;
  usedProvider: string;
  attemptsCount: number;
  /** Estimated by FinOps, rejected attempts included. */
  costUsd?: number;
  /** Why earlier answers were rejected. Absent when none was. */
  rejectedFor?: readonly ResponseDefect[];
}

/** Below this output limit, thinking would leave no room for the answer. */
const MIN_MAX_TOKENS_FOR_THINKING = 2048;

/** Safety bound: the quota manager stops offering keys well before. */
const MAX_KEYS_PER_MODEL = 20;

interface Candidate {
  modelId: string;
  family: string;
  creds: CredentialResolution;
  /** Rank of the model. Trying another key of the same model does not raise it. */
  attempt: number;
  /** Set by the caller when only this key is exhausted, not the model. */
  retryWithAnotherKey: boolean;
}

/** Unknown stays unknown: zero would claim that the call was free. */
function addCosts(first: number | undefined, second: number | undefined): number | undefined {
  if (first === undefined) return second;
  return second === undefined ? first : first + second;
}

/** Answers that were paid for but could not be used. */
class RejectedAnswers {
  private readonly defects = new Set<ResponseDefect>();
  private costUsd: number | undefined;
  private best: SmartExecuteResult | undefined;

  add(answer: SmartExecuteResult, defects: readonly ResponseDefect[]): void {
    for (const defect of defects) this.defects.add(defect);
    this.costUsd = addCosts(this.costUsd, answer.costUsd);
    if (!this.best || isEmptyResponse(this.best.result)) this.best = answer;
  }

  /** Adds what the rejected answers cost to the one that is served. */
  serve(answer: SmartExecuteResult): SmartExecuteResult {
    if (!this.best) return answer;
    const costUsd = addCosts(this.costUsd, answer.costUsd);
    return { ...answer, costUsd, rejectedFor: [...this.defects] };
  }

  /**
   * When no model did better, the caller still gets an answer: the agent loop explains a wrong
   * tool call to the model, which an error would prevent.
   */
  serveBest(attemptsCount: number): SmartExecuteResult | undefined {
    if (!this.best) return undefined;
    const { costUsd } = this;
    return { ...this.best, attemptsCount, costUsd, rejectedFor: [...this.defects] };
  }
}

interface ExecutionBudget {
  startTime: number;
  deadlineMs: number;
  maxAttempts: number;
  targetName: string;
  sortedModels: string[];
  recipe: ResolvedRecipe;
}

/**
 * The recipe temperature is only a default. It is not added to a request that thinks:
 * Anthropic rejects a modified temperature while thinking is on.
 */
function withRecipeTemperature(
  request: SmartExecutionRequest,
  { temperature }: ResolvedRecipe,
): SmartExecutionRequest {
  const params: GenerationParams = request.params ?? {};
  const isThinking = params.thinking !== undefined && params.thinking.mode !== 'off';
  if (temperature === undefined || params.temperature !== undefined || isThinking) return request;
  return { ...request, params: { ...params, temperature } };
}

function hasStreamStarted(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && Reflect.get(error, '__streamStarted') === true
  );
}

/** Adapter to call directly, or `undefined` when Layer 0 speaks the protocol of the model. */
function dedicatedAdapterFor(modelConfig: ResolvedModelConfig): ProviderAdapter | undefined {
  if (modelConfig.protocol_family === 'gemini-native') return adapterRegistry.gemini;
  const name = modelConfig.native_adapter;
  if (name === undefined) return undefined;
  const adapter = Object.hasOwn(adapterRegistry, name)
    ? (Reflect.get(adapterRegistry, name) as ProviderAdapter)
    : undefined;
  if (!adapter) throw new Error(`SmartLayer: no adapter registered for "${name}"`);
  return adapter;
}

export class SmartLayer {
  private static instance: SmartLayer | null = null;

  private healthRegistry: ModelHealthRegistry;
  private credentialProvider: CredentialProvider;
  private serviceRegistry: ServiceRegistry;
  private executionLayer: ExecutionLayer;

  constructor(
    healthRegistry?: ModelHealthRegistry,
    credentialProvider?: CredentialProvider,
    serviceRegistry?: ServiceRegistry,
    executionLayer?: ExecutionLayer,
    private readonly spendingControl = new SpendingControl(),
  ) {
    this.healthRegistry = healthRegistry ?? ModelHealthRegistry.getInstance();
    this.credentialProvider = credentialProvider ?? CredentialProvider.getInstance();
    this.serviceRegistry = serviceRegistry ?? ServiceRegistry.getInstance();
    this.executionLayer = executionLayer ?? new ExecutionLayer();
  }

  public static getInstance(): SmartLayer {
    if (!SmartLayer.instance) {
      SmartLayer.instance = new SmartLayer();
    }
    return SmartLayer.instance;
  }

  public static resetInstance(): void {
    SmartLayer.instance = null;
  }

  private resolveCandidateModels(
    request: SmartExecutionRequest,
  ): Pick<ExecutionBudget, 'targetName' | 'sortedModels' | 'recipe'> {
    const candidates = this.listCandidateModels(request);
    return {
      ...candidates,
      sortedModels: this.applyFamilyChoice(candidates.sortedModels, request),
    };
  }

  private applyFamilyChoice(
    models: string[],
    { requiredFamily, preferredFamily }: SmartExecutionRequest,
  ): string[] {
    const isFrom = (family: string) => (modelId: string) =>
      this.healthRegistry.getFamilyForModel(modelId) === family;
    if (requiredFamily !== undefined) return models.filter(isFrom(requiredFamily));
    if (preferredFamily === undefined) return models;
    const preferred = models.filter(isFrom(preferredFamily));
    return [...new Set([...preferred, ...models])];
  }

  /** The budget is checked once per request, before the first paid call. */
  private async applySpendingLimit(
    request: SmartExecutionRequest,
    options?: SmartExecutionOptions,
  ): Promise<{ request: SmartExecutionRequest; options?: SmartExecutionOptions }> {
    const requested = request.params?.maxTokens ?? options?.effectiveMaxTokens;
    const maxTokens = await this.spendingControl.authorize(requested);
    if (maxTokens === undefined) return { request, options };
    const params: GenerationParams = { ...request.params, maxTokens };
    if (params.thinking && maxTokens < MIN_MAX_TOKENS_FOR_THINKING) {
      params.thinking = { mode: 'off' };
    }
    return {
      request: { ...request, params },
      options: { ...options, effectiveMaxTokens: maxTokens },
    };
  }

  private listCandidateModels(
    request: SmartExecutionRequest,
  ): Pick<ExecutionBudget, 'targetName' | 'sortedModels' | 'recipe'> {
    const targetName = request.serviceOrCategory || request.modelId || 'EXECUTOR';
    const recipe = this.serviceRegistry.getRecipe(targetName);
    if (request.candidateModels) {
      return { targetName, sortedModels: [...new Set(request.candidateModels)], recipe };
    }
    const candidateModels = recipe.models.length > 0 ? recipe.models : [targetName];
    const sortedModels = this.healthRegistry.sortByPreference(candidateModels);
    return { targetName, sortedModels, recipe };
  }

  private buildAdapterChatOptions(
    modelId: string,
    modelConfig: ResolvedModelConfig,
    request: SmartExecutionRequest,
    options: SmartExecutionOptions | undefined,
    apiKey: string,
    signal: AbortSignal,
  ): AdapterChatOptions {
    const adaptedParams = adaptParamsForTargetModel(
      request.params ?? {},
      modelConfig.capabilities,
      request.params?.maxTokens ?? options?.effectiveMaxTokens,
    );
    const common = {
      model: modelId,
      apiKey,
      familyConfig: modelConfig.familyConfig,
      tools: request.tools,
      tool_choice: request.tool_choice,
      temperature: adaptedParams.temperature,
    };
    if (modelConfig.native_adapter !== undefined) {
      const maxTokens = adaptedParams.maxTokens ?? options?.effectiveMaxTokens;
      return { ...common, max_tokens: maxTokens, ...request.options, signal };
    }
    const wireParams = toWireParams(
      modelConfig.protocol_family,
      adaptedParams,
      modelConfig.capabilities,
      options?.effectiveMaxTokens,
    );
    return {
      ...common,
      wireParams: {
        ...wireParams,
        ...request.wireParams,
      },
      ...request.options,
      signal,
    };
  }

  private async executeAttempt(
    modelId: string,
    request: SmartExecutionRequest,
    options: SmartExecutionOptions | undefined,
    recipe: ResolvedRecipe,
    creds: CredentialResolution,
    family: string,
    attemptsCount: number,
  ): Promise<SmartExecuteResult> {
    const reqStartTime = Date.now();
    let result: AdapterChatResult;

    const modelConfig = getModelConfig(modelId);

    const adapter = dedicatedAdapterFor(modelConfig);
    if (adapter) {
      const { controller, cleanup } = setupAbortController(recipe.timeoutMs, options?.signal);

      try {
        result = await adapter.chat(
          request.messages,
          this.buildAdapterChatOptions(
            modelId,
            modelConfig,
            request,
            options,
            creds.apiKey,
            controller.signal,
          ),
        );
      } finally {
        cleanup();
      }
    } else {
      result = await this.executionLayer.execute(modelId, request, {
        apiKey: creds.apiKey,
        timeoutMs: recipe.timeoutMs,
        signal: options?.signal,
        effectiveMaxTokens: options?.effectiveMaxTokens,
      });
    }

    this.healthRegistry.recordSuccess(modelId, Date.now() - reqStartTime, family);
    const { isWithinBudget, costUsd } = await this.spendingControl.record({
      modelId,
      provider: family,
      keyIndex: creds.keyIndex,
      messages: request.messages,
      content: result.content ?? '',
      usage: result.usage,
    });
    if (!isWithinBudget) throw new BudgetExceededError();
    return { result, usedModel: modelId, usedProvider: family, attemptsCount, costUsd };
  }

  private isAttemptEligible(modelId: string): boolean {
    if (this.healthRegistry.isCircuitOpen(modelId)) return false;
    return this.healthRegistry.tryAcquireHalfOpenProbe(modelId);
  }

  /**
   * A rate limit concerns one key: it blocks that key for the announced time and leaves the
   * health of the model alone. Any other error counts against the model.
   */
  private async handleCandidateFailure(
    candidate: Candidate,
    error: unknown,
    options?: SmartExecutionOptions,
  ): Promise<void> {
    if (options?.signal?.aborted || error instanceof BudgetExceededError) throw error;
    const { modelId, family, creds } = candidate;
    if (!isRateLimit(error)) {
      this.healthRegistry.recordFailure(modelId, error, family);
      return;
    }
    const waitSeconds = waitSecondsOf(error);
    await this.credentialProvider.recordQuotaExceeded(modelId, creds.keyIndex, waitSeconds);
    candidate.retryWithAnotherKey = true;
  }

  private prepareExecutionBudget(
    request: SmartExecutionRequest,
    options?: SmartExecutionOptions,
  ): ExecutionBudget {
    const candidates = this.resolveCandidateModels(request);
    const { deadlineMs, maxAttempts } = candidates.recipe;
    return {
      startTime: Date.now(),
      deadlineMs: Math.min(options?.deadlineMs ?? deadlineMs, deadlineMs),
      maxAttempts: Math.min(options?.maxAttempts ?? maxAttempts, maxAttempts),
      ...candidates,
    };
  }

  /** An attempt started just before the deadline must not outlive it. */
  private recipeForNextAttempt({ recipe, startTime, deadlineMs }: ExecutionBudget): ResolvedRecipe {
    const remainingMs = Math.max(1, startTime + deadlineMs - Date.now());
    return { ...recipe, timeoutMs: Math.min(recipe.timeoutMs, remainingMs) };
  }

  private async *iterateEligibleCandidates(budget: ExecutionBudget): AsyncIterable<Candidate> {
    let attempt = 0;
    for (const modelId of budget.sortedModels) {
      if (attempt >= budget.maxAttempts) return;
      let wasTried = false;
      for await (const candidate of this.iterateKeys(modelId, attempt + 1, budget)) {
        wasTried = true;
        yield candidate;
      }
      if (wasTried) attempt += 1;
    }
  }

  /** Offers the keys of one model, one at a time, for as long as they are the only problem. */
  private async *iterateKeys(
    modelId: string,
    attempt: number,
    budget: ExecutionBudget,
  ): AsyncIterable<Candidate> {
    const family =
      this.healthRegistry.getFamilyForModel(modelId) || budget.recipe.family || 'openai';
    const triedKeys = new Set<number>();

    while (triedKeys.size < MAX_KEYS_PER_MODEL) {
      if (Date.now() - budget.startTime >= budget.deadlineMs) return;
      if (!this.isAttemptEligible(modelId)) return;
      try {
        const creds = await this.credentialProvider.getKey(family, modelId);
        if (!creds?.apiKey || triedKeys.has(creds.keyIndex)) return;
        triedKeys.add(creds.keyIndex);
        const candidate = { modelId, family, creds, attempt, retryWithAnotherKey: false };
        yield candidate;
        if (!candidate.retryWithAnotherKey) return;
      } finally {
        this.healthRegistry.releaseHalfOpenProbe(modelId);
      }
    }
  }

  public async execute(
    request: SmartExecutionRequest,
    options?: SmartExecutionOptions,
  ): Promise<SmartExecuteResult> {
    const budget = this.prepareExecutionBudget(request, options);
    const limited = await this.applySpendingLimit(request, options);
    const effectiveRequest = withRecipeTemperature(limited.request, budget.recipe);
    let attemptsCount = 0;
    let lastError: unknown = null;
    const rejected = new RejectedAnswers();

    for await (const candidate of this.iterateEligibleCandidates(budget)) {
      attemptsCount = candidate.attempt;
      try {
        const answer = await this.executeAttempt(
          candidate.modelId,
          effectiveRequest,
          limited.options,
          this.recipeForNextAttempt(budget),
          candidate.creds,
          candidate.family,
          attemptsCount,
        );
        const defects = findResponseDefects(answer.result, request);
        if (defects.length === 0) return rejected.serve(answer);
        // The provider works: its health and its key are left alone.
        rejected.add(answer, defects);
        console.warn(`[SmartLayer] ${candidate.modelId} rejected: ${defects.join(', ')}`);
      } catch (error: unknown) {
        lastError = error;
        await this.handleCandidateFailure(candidate, error, options);
      }
    }

    const served = rejected.serveBest(attemptsCount);
    if (served) return served;
    throw (
      lastError ||
      new Error(
        `SmartLayer: Request for "${budget.targetName}" failed after ${attemptsCount} attempts or deadline exceeded`,
      )
    );
  }

  private async *streamDedicatedAdapter(
    adapter: ProviderAdapter,
    modelId: string,
    request: SmartExecutionRequest,
    options: SmartExecutionOptions | undefined,
    recipe: ResolvedRecipe,
    creds: CredentialResolution,
    family: string,
    modelConfig: ResolvedModelConfig,
  ): AsyncIterable<
    StreamChunk & { usedModel?: string; usedProvider?: string; _started?: boolean }
  > {
    const { controller, cleanup } = setupAbortController(recipe?.timeoutMs, options?.signal);

    try {
      const result = await adapter.chat(
        request.messages,
        this.buildAdapterChatOptions(
          modelId,
          modelConfig,
          request,
          options,
          creds.apiKey,
          controller.signal,
        ),
      );

      yield {
        content: result.content ?? undefined,
        thought: result.thought ?? undefined,
        toolCalls: result.toolCalls ?? undefined,
        done: true,
        usedModel: modelId,
        usedProvider: family,
        _started: true,
      };
    } finally {
      cleanup();
    }
  }

  private async *streamExecutionLayerFallback(
    modelId: string,
    request: SmartExecutionRequest,
    options: SmartExecutionOptions | undefined,
    recipe: ResolvedRecipe,
    creds: CredentialResolution,
    family: string,
  ): AsyncIterable<
    StreamChunk & { usedModel?: string; usedProvider?: string; _started?: boolean }
  > {
    const stream = this.executionLayer.executeStream(modelId, request, {
      apiKey: creds.apiKey,
      timeoutMs: recipe.timeoutMs,
      signal: options?.signal,
      effectiveMaxTokens: options?.effectiveMaxTokens,
    });

    for await (const chunk of stream) {
      const _started = !!(chunk.content || chunk.thought || chunk.toolCalls);
      yield { ...chunk, usedModel: modelId, usedProvider: family, _started };
    }
  }

  private resolveTargetStream(
    modelId: string,
    request: SmartExecutionRequest,
    options: SmartExecutionOptions | undefined,
    recipe: ResolvedRecipe,
    creds: CredentialResolution,
    family: string,
  ): AsyncIterable<
    StreamChunk & { usedModel?: string; usedProvider?: string; _started?: boolean }
  > {
    const modelConfig = getModelConfig(modelId);
    const adapter = dedicatedAdapterFor(modelConfig);
    if (adapter) {
      return this.streamDedicatedAdapter(
        adapter,
        modelId,
        request,
        options,
        recipe,
        creds,
        family,
        modelConfig,
      );
    }
    return this.streamExecutionLayerFallback(modelId, request, options, recipe, creds, family);
  }

  private async *streamAttempt(
    modelId: string,
    request: SmartExecutionRequest,
    options: SmartExecutionOptions | undefined,
    recipe: ResolvedRecipe,
    creds: CredentialResolution,
    family: string,
  ): AsyncIterable<StreamChunk & { usedModel?: string; usedProvider?: string }> {
    const reqStartTime = Date.now();
    let streamStarted = false;
    let received = '';

    try {
      const targetStream = this.resolveTargetStream(
        modelId,
        request,
        options,
        recipe,
        creds,
        family,
      );

      for await (const chunk of targetStream) {
        if (!streamStarted && chunk._started) {
          streamStarted = true;
        }
        received += `${chunk.thought ?? ''}${chunk.content ?? ''}`;
        delete chunk._started;
        yield chunk;
      }

      this.healthRegistry.recordSuccess(modelId, Date.now() - reqStartTime, family);
    } catch (error: unknown) {
      if (streamStarted && typeof error === 'object' && error !== null) {
        Reflect.set(error, '__streamStarted', true);
      }
      throw error;
    } finally {
      // Also reached when the consumer stops reading: what was received is billed. The answer
      // is already delivered, so an exceeded budget only stops the next request.
      if (streamStarted) {
        await this.spendingControl.record({
          modelId,
          provider: family,
          keyIndex: creds.keyIndex,
          messages: request.messages,
          content: received,
        });
      }
    }
  }

  public async *executeStream(
    request: SmartExecutionRequest,
    options?: SmartExecutionOptions,
  ): AsyncIterable<StreamChunk & { usedModel?: string; usedProvider?: string }> {
    const budget = this.prepareExecutionBudget(request, options);
    const limited = await this.applySpendingLimit(request, options);
    const effectiveRequest = withRecipeTemperature(limited.request, budget.recipe);
    let attemptsCount = 0;
    let lastError: unknown = null;

    for await (const candidate of this.iterateEligibleCandidates(budget)) {
      attemptsCount = candidate.attempt;
      try {
        yield* this.streamAttempt(
          candidate.modelId,
          effectiveRequest,
          limited.options,
          this.recipeForNextAttempt(budget),
          candidate.creds,
          candidate.family,
        );
        return;
      } catch (error: unknown) {
        if (hasStreamStarted(error)) throw error;
        lastError = error;
        await this.handleCandidateFailure(candidate, error, options);
      }
    }

    throw (
      lastError ||
      new Error(
        `SmartLayer: Streaming request for "${budget.targetName}" failed after ${attemptsCount} attempts or deadline exceeded`,
      )
    );
  }
}

export const smartLayer = SmartLayer.getInstance();
