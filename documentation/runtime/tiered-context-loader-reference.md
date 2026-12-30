# Tiered Context Loader & ContextWindowService (SS-22) — Technical Reference

## Classes & API Specifications

### `TieredContextLoader`

Located in `src/core/context/TieredContextLoader.ts`.

```typescript
export class TieredContextLoader {
  init(): void;
  load(
    chatId: string,
    message: { sender: string; sourceChannel?: string; systemContext?: string; text?: unknown },
    currentEntry?: MemoryEntry | null,
  ): Promise<UnifiedContext>;
  clearAuthorityCache(): void;
}

export interface MemoryEntry {
  readonly role: string;
  readonly content: string;
  readonly timestamp?: number;
}

export interface UnifiedContext {
  systemPrompt: string;
  recentMessages: Array<{ role: string; content: string }>;
  history: Array<{ role: string; content: string }>;
  authority: Authority;
  userSnapshot: UserSnapshot | null;
  groupBasics: GroupBasics | null;
  blueprint: Record<string, unknown>;
  mode: string;
}
```

| Parameter | Required | Description |
| :--- | :--- | :--- |
| `chatId` | Yes | Conversation to load. An identifier ending in `@g.us` is a group. |
| `message` | Yes | Message being processed. |
| `currentEntry` | No | Entry returned by `workingMemory.addMessage` for that message. |

`load` reads the last 5 entries of working memory. It removes `currentEntry` from `recentMessages` and `history`. The ReAct caller passes it, then appends the current message itself, with its images and file notice; in a group, the appended text keeps the `[name] [hash]: ` prefix of the entry. The native audio flow passes no `currentEntry` and only uses `systemPrompt`.

### `ContextWindowService`

Located in `src/services/runtime/ContextWindowService.ts`. Manages token limits per model and garbage collection triggers.

```typescript
export class ContextWindowService {
  getLimit(model?: string): number;
  setActiveModel(model: string): void;
  getActiveModel(): string;
  estimateTokens(content: unknown): number;
  updateConsumption(chatId: string, tokens: number): void;
  getUsage(chatId: string, history?: unknown[]): ContextUsage;
  isThresholdReached(chatId: string, history: unknown[]): boolean;
}

export interface ContextUsage {
  consumed: number;
  limit: number;
  percentage: number;
  model: string;
}
```

### Model Token Limits (Hardcoded & Dynamic)

| Model Name | Default Window Limit (Tokens) | GC Trigger Threshold (80%) |
| :--- | :--- | :--- |
| `gemini-3.5-flash` | 1,048,576 | 838,860 |
| `gemini-3.1-pro-preview` | 2,097,152 | 1,677,721 |
| `kimi-for-coding` | 262,144 | 209,715 |
| `codestral-latest` | 32,768 | 26,214 |
| *Unknown Fallback* | 131,072 | 104,857 |
