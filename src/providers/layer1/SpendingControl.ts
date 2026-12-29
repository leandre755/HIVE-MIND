/**
 * Session budget and usage accounting for SmartLayer.
 */

import { quotaManager } from '../../services/quotaManager.js';
import { getRuntime, type FinOps } from '../activeRuntime.js';
import { BudgetExceededError, estimateTokens, throttledMaxTokens } from '../tokenBudget.js';
import type { ChatMessage, TokenUsage } from '../types.js';

export interface BilledCall {
  modelId: string;
  provider: string;
  keyIndex: number;
  messages: ChatMessage[];
  content: string;
  usage?: TokenUsage;
}

export class SpendingControl {
  constructor(
    private readonly resolveFinOps: () => Promise<FinOps> = async () => (await getRuntime()).finOps,
  ) {}

  /**
   * Output limit imposed by the budget, or `undefined` when it imposes none. A spent budget is
   * refused here rather than after one more paid call.
   */
  public async authorize(requestedMaxTokens?: number): Promise<number | undefined> {
    const lambda = (await this.resolveFinOps()).calculateLambda();
    if (lambda >= 1) throw new BudgetExceededError();
    return throttledMaxTokens(requestedMaxTokens, lambda);
  }

  /** Returns whether the session is still within its budget. */
  public async record(call: BilledCall): Promise<boolean> {
    const { prompt, completion } = tokensOf(call);
    await quotaManager.recordUsage(call.provider, call.modelId, prompt + completion, call.keyIndex);
    const finOps = await this.resolveFinOps();
    return finOps.recordUsage(call.modelId, prompt, completion).budgetSafe;
  }
}

function tokensOf({ messages, content, usage }: BilledCall): {
  prompt: number;
  completion: number;
} {
  const prompt = usage?.prompt_tokens ?? 0;
  const completion = usage?.completion_tokens ?? 0;
  if (prompt + completion > 0) return { prompt, completion };
  return { prompt: estimateTokens(messages, null), completion: estimateTokens([], content) };
}
