import { callAnthropic } from './anthropic.js'
import type { RouterConfig } from './config.js'
import { loadRouterConfig } from './config.js'
import { Ledger, estimateCostUsd, formatUsd } from './cost.js'
import { callDeepSeek, describeJsonSchema, type ProviderResult } from './deepseek.js'
import type {
  Completion,
  CompletionRequest,
  JsonCompletion,
  JsonCompletionRequest,
  Message,
  Usage,
} from './types.js'
import { EMPTY_USAGE, LlmError } from './types.js'

/**
 * Point de passage unique vers les modèles.
 *
 * Convention du projet : **aucun bot n'appelle une API de modèle directement**.
 * Tout transite ici, ce qui donne un seul endroit où changer de fournisseur,
 * mesurer les coûts et borner les échecs.
 *
 * Le contrat rendu aux appelants est le même que celui de `BotActions` : une action
 * se termine toujours, dans un délai connu, en rendant compte de ce qui s'est passé.
 * Un modèle qui met trois minutes à répondre « je ne sais pas » est inexploitable
 * par une boucle d'agent.
 */

export * from './types.js'
export { ROUTES, type Route, type RouterConfig, loadRouterConfig } from './config.js'
export {
  type LedgerEntry,
  type LedgerSnapshot,
  formatUsd,
  isDeepSeekPeak,
  projectHourlyUsd,
} from './cost.js'

/** Attente entre deux tentatives : courte, l'objectif est de replanifier vite. */
const RETRY_BASE_MS = 400
const RETRY_MAX_MS = 4_000

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  }
}

/**
 * Isole l'objet JSON d'une réponse.
 *
 * Le mode JSON de DeepSeek devrait rendre du JSON nu, mais un modèle qui déborde
 * sur un bloc de code reste fréquent. Rattraper ce cas coûte trois lignes et évite
 * une reprise facturée.
 */
function extractJson(text: string): unknown {
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(text.trim())
  const candidate = fenced?.[1] ?? text.trim()
  return JSON.parse(candidate)
}

export class LlmRouter {
  private readonly config: RouterConfig
  private readonly ledger = new Ledger()

  constructor(overrides: Partial<RouterConfig> = {}) {
    this.config = { ...loadRouterConfig(), ...overrides }
  }

  /** Réponse en texte libre. */
  async complete(request: CompletionRequest): Promise<Completion> {
    return this.run(request, request.system, undefined, (text) => text)
  }

  /**
   * Réponse structurée, validée.
   *
   * `request.parse` est la seule garantie de conformité : Claude applique le schéma
   * nativement, DeepSeek ne fait que le lire dans le prompt. Une validation qui
   * échoue déclenche une reprise en renvoyant l'erreur au modèle, ce qui suffit
   * dans la plupart des cas.
   */
  async completeJson<T>(request: JsonCompletionRequest<T>): Promise<JsonCompletion<T>> {
    const route = this.config.routes[request.task]
    // Claude reçoit le schéma en paramètre, DeepSeek dans son prompt système.
    const system =
      route.provider === 'deepseek'
        ? describeJsonSchema(request.system, request.schema)
        : request.system

    let parsed: T | undefined
    const completion = await this.run(request, system, request.schema, (text) => {
      parsed = request.parse(extractJson(text))
      return text
    })

    return { ...completion, data: parsed as T }
  }

  /** Cumul des appels depuis le démarrage du processus. */
  stats() {
    return this.ledger.snapshot()
  }

  /**
   * Boucle d'appel commune : routage, reprises bornées, comptabilité.
   *
   * `validate` sert aux réponses structurées — lever dedans vaut échec de la
   * tentative, au même titre qu'un 500. Les tentatives ratées sont **facturées**,
   * donc leur consommation est cumulée dans le résultat.
   */
  private async run(
    request: CompletionRequest,
    system: string,
    schema: Record<string, unknown> | undefined,
    validate: (text: string) => unknown,
  ): Promise<Completion> {
    const route = this.config.routes[request.task]
    const maxTokens = request.maxTokens ?? route.maxTokens
    // Les bornes viennent de la voie, pas d'un réglage global : `decide` répond en
    // 1,3 s et `strategize` en deux minutes, aucune valeur unique ne convient aux
    // deux. Les variables d'environnement ne servent qu'aux expérimentations.
    const timeoutMs = this.config.timeoutOverrideMs ?? route.timeoutMs
    const budgetMs = this.config.budgetOverrideMs ?? route.budgetMs
    const startedAt = Date.now()

    let messages: readonly Message[] = request.messages
    let usage: Usage = EMPTY_USAGE
    let lastError: LlmError | undefined

    for (let attempt = 1; attempt <= this.config.maxRetries + 1; attempt += 1) {
      if (attempt > 1 && Date.now() - startedAt >= budgetMs) {
        break
      }

      let result: ProviderResult
      try {
        result =
          route.provider === 'deepseek'
            ? await callDeepSeek(this.config, {
                system,
                messages,
                effort: route.effort,
                maxTokens,
                thinking: route.thinking,
                timeoutMs,
                json: schema !== undefined,
              })
            : await callAnthropic(this.config, {
                system,
                messages,
                effort: route.effort,
                maxTokens,
                timeoutMs,
                ...(schema ? { schema } : {}),
              })
      } catch (error) {
        lastError = error instanceof LlmError ? error : new LlmError(String(error), false, error)
        if (!lastError.retryable) throw lastError
        await delay(Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS))
        continue
      }

      usage = addUsage(usage, result.usage)

      try {
        validate(result.text)
      } catch (error) {
        // Réponse reçue mais inexploitable. On la renvoie au modèle avec le motif :
        // c'est nettement plus efficace que de rejouer la même demande à l'identique.
        const reason = error instanceof Error ? error.message : String(error)
        lastError = new LlmError(`Réponse invalide : ${reason}`, true, error)
        messages = [
          ...messages,
          { role: 'assistant', content: result.text },
          {
            role: 'user',
            content: `Ta réponse n'est pas exploitable : ${reason}. Renvoie uniquement le json valide attendu, sans aucun autre texte.`,
          },
        ]
        continue
      }

      const completion: Completion = {
        text: result.text,
        task: request.task,
        provider: route.provider,
        model: result.model,
        usage,
        costUsd: estimateCostUsd(route.provider, usage),
        latencyMs: Date.now() - startedAt,
        attempts: attempt,
      }

      this.ledger.record(completion)
      if (this.config.log) this.log(completion)
      return completion
    }

    throw (
      lastError ??
      new LlmError(`Aucune réponse exploitable pour la tâche « ${request.task} »`, false)
    )
  }

  private log(completion: Completion): void {
    const { usage } = completion
    const cache = usage.cachedInputTokens > 0 ? ` (${usage.cachedInputTokens} en cache)` : ''
    const retries = completion.attempts > 1 ? ` · ${completion.attempts} tentatives` : ''
    console.log(
      `[llm] ${completion.task} · ${completion.model} · ` +
        `${(completion.latencyMs / 1000).toFixed(1)} s · ` +
        `${usage.inputTokens + usage.cachedInputTokens}→${usage.outputTokens} tok${cache} · ` +
        `${formatUsd(completion.costUsd)}${retries}`,
    )
  }
}

/**
 * Instance partagée, créée à la première utilisation.
 *
 * Retarder la construction évite de réclamer les clés d'API aux outils qui ne
 * parlent à aucun modèle — la sonde Minecraft, le banc d'essai des actions.
 */
let shared: LlmRouter | undefined

export function llmRouter(): LlmRouter {
  shared ??= new LlmRouter()
  return shared
}
