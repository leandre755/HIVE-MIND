/**
 * Accès à l'infrastructure d'exécution, partagée par la cascade et `SmartLayer` : les deux
 * doivent dépenser sur le même budget de session.
 */

/**
 * Surface de `RuntimeFinOps` consommée par les fournisseurs. Déclarée ici et non importée :
 * `RuntimeInfrastructure` importe le routeur, un import statique créerait un cycle.
 */
export interface FinOps {
  /** 0 : rien de dépensé ; 1 : budget de session entièrement consommé. */
  calculateLambda(): number;
  recordUsage(
    modelId: string,
    promptTokens: number,
    completionTokens: number,
  ): { budgetSafe: boolean; totalCost?: number };
}

interface RuntimeWithFinOps {
  finOps: FinOps;
}

let activeRuntime: RuntimeWithFinOps | null = null;

export async function getRuntime(): Promise<RuntimeWithFinOps> {
  if (activeRuntime) return activeRuntime;
  try {
    const serviceContainer = (
      globalThis as unknown as {
        container?: {
          has(name: string): boolean;
          get(name: string): unknown;
        };
      }
    ).container;
    if (serviceContainer?.has('runtime')) {
      activeRuntime = serviceContainer.get('runtime') as RuntimeWithFinOps;
      return activeRuntime;
    }
  } catch {
    /* Conteneur absent ou incomplet : une instance locale prend le relais. */
  }
  const { AIRuntimeInfrastructure } =
    (await import('../services/runtime/RuntimeInfrastructure.js')) as {
      AIRuntimeInfrastructure: new () => RuntimeWithFinOps;
    };
  activeRuntime = new AIRuntimeInfrastructure();
  return activeRuntime;
}
