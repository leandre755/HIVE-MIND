/**
 * Layer 1 Credential Provider
 *
 * Handles API key selection and rotation relying on envResolver and QuotaManager
 * while ensuring Layer 0 remains entirely stateless.
 */

import { envResolver } from '../../services/envResolver.js';
import { quotaManager } from '../../services/quotaManager.js';

export interface CredentialResolution {
  apiKey: string;
  keyIndex: number;
  provider: string;
}

export class CredentialProvider {
  private static instance: CredentialProvider | null = null;
  private rotationMap: Map<string, number> = new Map();

  public static getInstance(): CredentialProvider {
    if (!CredentialProvider.instance) {
      CredentialProvider.instance = new CredentialProvider();
    }
    return CredentialProvider.instance;
  }

  public static resetInstance(): void {
    CredentialProvider.instance = null;
  }

  public async getKey(
    providerName: string,
    modelId?: string,
  ): Promise<CredentialResolution | null> {
    if (!providerName) return null;

    if (modelId) return this.getKeyWithinQuota(providerName, modelId);

    // Without a model there is no quota to check: rotate over the available keys.
    const availableIndices = envResolver.getAvailableKeysForProvider(providerName);
    if (!availableIndices || availableIndices.length === 0) {
      return null;
    }

    const lastPos = this.rotationMap.get(providerName) ?? -1;
    const nextPos = (lastPos + 1) % availableIndices.length;
    this.rotationMap.set(providerName, nextPos);

    const keyIndex = availableIndices.at(nextPos) ?? 1;
    const apiKey = envResolver.resolveProviderKey(providerName, keyIndex);

    if (!apiKey) {
      return null;
    }

    return {
      apiKey,
      keyIndex,
      provider: providerName,
    };
  }

  /**
   * `null` means every key is over quota, or that the quota cannot be read. Handing out a
   * key anyway would turn a refusal into a burst of 429s.
   */
  private async getKeyWithinQuota(
    provider: string,
    modelId: string,
  ): Promise<CredentialResolution | null> {
    try {
      const keyIndex = await quotaManager.getAvailableKeyForModel(modelId, provider);
      if (keyIndex === null) return null;
      const apiKey = envResolver.resolveProviderKey(provider, keyIndex);
      return apiKey ? { apiKey, keyIndex, provider } : null;
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(
        `[CredentialProvider] Quota illisible pour ${modelId}, modèle sauté : ${reason}`,
      );
      return null;
    }
  }

  public async recordQuotaExceeded(
    modelId: string,
    keyIndex: number = 1,
    timeoutSeconds: number = 60,
  ): Promise<void> {
    if (!modelId) return;
    try {
      await quotaManager.recordQuotaExceeded(modelId, timeoutSeconds, keyIndex);
    } catch {
      // Ignore quotaManager errors safely
    }
  }
}

export const credentialProvider = CredentialProvider.getInstance();
