import Anthropic from '@anthropic-ai/sdk'

import type { RouterConfig } from './config.js'
import { requireApiKey } from './config.js'
import type { ProviderResult } from './deepseek.js'
import type { Effort, Message } from './types.js'
import { LlmError } from './types.js'

/**
 * Fournisseur Claude, pour la voie `narrate` : nommer les lieux, écrire la
 * chronique. Rare et cher, donc réservé à ce qui se lit.
 */

export interface AnthropicCall {
  readonly system: string
  readonly messages: readonly Message[]
  readonly effort: Effort
  readonly maxTokens: number
  /** Borne de cet appel, propre à la voie empruntée. */
  readonly timeoutMs: number
  /** Schéma appliqué nativement par Claude, contrairement à DeepSeek. */
  readonly schema?: Record<string, unknown>
}

let client: Anthropic | undefined

function getClient(config: RouterConfig): Anthropic {
  client ??= new Anthropic({
    apiKey: requireApiKey('anthropic'),
    // Reprises pilotées par le routeur, comme pour DeepSeek ; borne de temps
    // passée par appel, parce qu'elle dépend de la voie empruntée.
    maxRetries: 0,
  })
  return client
}

export async function callAnthropic(
  config: RouterConfig,
  call: AnthropicCall,
): Promise<ProviderResult> {
  let response: Anthropic.Message
  try {
    response = await getClient(config).messages.create({
      model: config.anthropicModel,
      max_tokens: call.maxTokens,
      // Le contexte stable est marqué pour le cache. En dessous de 512 tokens
      // (minimum d'Opus 5) rien n'est mis en cache, sans erreur ni avertissement.
      system: [{ type: 'text', text: call.system, cache_control: { type: 'ephemeral' } }],
      messages: call.messages.map((m) => ({ role: m.role, content: m.content })),
      output_config: {
        effort: call.effort,
        ...(call.schema ? { format: { type: 'json_schema', schema: call.schema } } : {}),
      },
      // Pas de `thinking` : la réflexion adaptative est active par défaut sur Opus 5.
      // Pas de `temperature` ni `top_p` non plus : ces paramètres sont rejetés (400).
      // Pas de `fallbacks` de refus : nos prompts parlent de cabanes et de forêts,
      // le risque de déclenchement des classificateurs est nul et l'endpoint beta
      // alourdirait le routeur pour rien. À reconsidérer si un refus survient.
    }, { timeout: call.timeoutMs })
  } catch (error) {
    throw toLlmError(error)
  }

  // Un refus arrive en HTTP 200 avec un `content` vide : lire `content[0]` sans
  // vérifier `stop_reason` produirait une erreur illisible en aval.
  if (response.stop_reason === 'refusal') {
    const category = response.stop_details?.category ?? 'non précisée'
    throw new LlmError(`Claude a refusé de répondre (catégorie : ${category})`, false)
  }

  const text = response.content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('')
    .trim()

  if (!text) {
    throw new LlmError(`Claude a renvoyé une réponse vide (stop_reason : ${response.stop_reason})`, true)
  }

  return {
    text,
    model: response.model,
    usage: {
      inputTokens: response.usage.input_tokens,
      cachedInputTokens: response.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
      outputTokens: response.usage.output_tokens,
    },
  }
}

function toLlmError(error: unknown): LlmError {
  if (error instanceof Anthropic.APIConnectionError) {
    return new LlmError(`Claude injoignable : ${error.message}`, true, error)
  }
  if (error instanceof Anthropic.APIError) {
    const status = error.status ?? 0
    const retryable = status === 408 || status === 409 || status === 429 || status >= 500
    return new LlmError(`Claude a répondu ${status} : ${error.message}`, retryable, error)
  }
  return new LlmError(`Échec de l'appel Claude : ${String(error)}`, false, error)
}
