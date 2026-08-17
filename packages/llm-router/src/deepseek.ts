import OpenAI from 'openai'

import type { RouterConfig } from './config.js'
import { requireApiKey } from './config.js'
import type { Effort, Message, Usage } from './types.js'
import { LlmError } from './types.js'

/**
 * Fournisseur DeepSeek, via l'endpoint compatible OpenAI.
 *
 * On passe par le SDK `openai` et non par du HTTP écrit à la main : c'est la même
 * règle que côté Mineflayer — si un greffon fait le travail, on ne le refait pas.
 */

type BaseParams = OpenAI.Chat.ChatCompletionCreateParamsNonStreaming

/**
 * Deux écarts au SDK OpenAI, d'où la réécriture de ces deux champs seulement — le
 * reste garde son typage :
 *
 * - `reasoning_effort: 'max'` n'existe pas dans l'union d'OpenAI, qui ne connaît
 *   que les niveaux des modèles o-series ;
 * - `thinking` est propre à DeepSeek, à passer en `extra_body` avec leur SDK
 *   Python, mais qui se sérialise tel quel depuis le corps en TypeScript.
 */
type DeepSeekParams = Omit<BaseParams, 'reasoning_effort'> & {
  reasoning_effort?: Effort
  thinking?: { type: 'disabled' }
}

/**
 * Champs de cache propres à DeepSeek, absents du type `CompletionUsage` d'OpenAI.
 * Optionnels : s'ils manquent on facture tout au tarif plein plutôt que de
 * sous-estimer le coût.
 */
interface DeepSeekUsage {
  readonly prompt_cache_hit_tokens?: number
  readonly prompt_cache_miss_tokens?: number
}

export interface DeepSeekCall {
  readonly system: string
  readonly messages: readonly Message[]
  readonly effort: Effort
  readonly maxTokens: number
  /** Réflexion. Active par défaut chez DeepSeek, y compris en effort `low`. */
  readonly thinking: boolean
  /** Borne de cet appel, propre à la voie empruntée. */
  readonly timeoutMs: number
  /** Active `response_format: json_object`. Le schéma, lui, part dans le prompt. */
  readonly json: boolean
}

export interface ProviderResult {
  readonly text: string
  readonly model: string
  readonly usage: Usage
}

let client: OpenAI | undefined

function getClient(config: RouterConfig): OpenAI {
  client ??= new OpenAI({
    apiKey: requireApiKey('deepseek'),
    baseURL: config.deepseekBaseUrl,
    // Les reprises sont pilotées par le routeur, qui borne le temps total. La
    // borne de temps est passée par appel : elle dépend de la voie empruntée.
    maxRetries: 0,
  })
  return client
}

/**
 * Prépare le prompt système pour une sortie JSON.
 *
 * DeepSeek ne sait pas appliquer un JSON Schema : son mode JSON garantit du JSON
 * syntaxiquement valide, rien de plus. Sa doc exige en outre le mot « json » dans
 * le prompt et un exemple de format. On lui décrit donc le schéma en clair — c'est
 * une consigne, pas une contrainte, d'où la validation obligatoire au retour.
 *
 * L'ajout se fait en **fin** de prompt système pour préserver le préfixe commun,
 * que le cache de DeepSeek reconnaît.
 */
export function describeJsonSchema(system: string, schema: Record<string, unknown>): string {
  return [
    system,
    '',
    'Réponds exclusivement par un objet json valide conforme à ce schéma JSON Schema :',
    JSON.stringify(schema, null, 2),
    '',
    "N'écris rien avant ni après le json : ni explication, ni bloc de code, ni balise.",
  ].join('\n')
}

export async function callDeepSeek(
  config: RouterConfig,
  call: DeepSeekCall,
): Promise<ProviderResult> {
  const params: DeepSeekParams = {
    model: config.deepseekModel,
    messages: [
      { role: 'system', content: call.system },
      ...call.messages.map((m) => ({ role: m.role, content: m.content })),
    ],
    max_tokens: call.maxTokens,
    // `reasoning_effort` n'a plus de sens quand la réflexion est coupée.
    ...(call.thinking ? { reasoning_effort: call.effort } : { thinking: { type: 'disabled' as const } }),
    ...(call.json ? { response_format: { type: 'json_object' as const } } : {}),
    // Ni `temperature` ni `top_p` : le mode réflexion de DeepSeek les rejette.
  }

  let completion: OpenAI.Chat.ChatCompletion
  try {
    completion = await getClient(config).chat.completions.create(params as BaseParams, {
      timeout: call.timeoutMs,
    })
  } catch (error) {
    throw toLlmError(error)
  }

  const choice = completion.choices[0]

  // Plafond atteint : la réponse est coupée en plein milieu. Sans ce test, une
  // sortie json tronquée remonte en « JSON.parse a échoué », ce qui envoie
  // chercher le problème du mauvais côté. La réflexion étant décomptée ici, le
  // vrai correctif est presque toujours d'augmenter `maxTokens`.
  if (choice?.finish_reason === 'length') {
    throw new LlmError(
      `DeepSeek a atteint le plafond de ${call.maxTokens} tokens avant de finir` +
        (call.thinking ? ' (la réflexion est décomptée de ce plafond)' : ''),
      false,
    )
  }

  const text = choice?.message.content?.trim()
  if (!text) {
    // Cas documenté par DeepSeek : « the API may occasionally return empty content ».
    // Transitoire par nature, donc on laisse le routeur réessayer.
    throw new LlmError('DeepSeek a renvoyé un contenu vide', true)
  }

  const usage = completion.usage as (OpenAI.CompletionUsage & DeepSeekUsage) | undefined
  const cached = usage?.prompt_cache_hit_tokens ?? 0
  const prompt = usage?.prompt_tokens ?? 0

  return {
    text,
    model: completion.model || config.deepseekModel,
    usage: {
      // `prompt_tokens` inclut les tokens servis par le cache : les retrancher
      // évite de les facturer deux fois.
      inputTokens: usage?.prompt_cache_miss_tokens ?? Math.max(prompt - cached, 0),
      cachedInputTokens: cached,
      // DeepSeek gère son cache tout seul, sans écriture facturée à part.
      cacheWriteTokens: 0,
      // Inclut la réflexion (`reasoning_content`), facturée au tarif de sortie.
      outputTokens: usage?.completion_tokens ?? 0,
    },
  }
}

function toLlmError(error: unknown): LlmError {
  if (error instanceof OpenAI.APIConnectionError) {
    return new LlmError(`DeepSeek injoignable : ${error.message}`, true, error)
  }
  if (error instanceof OpenAI.APIError) {
    const status = error.status ?? 0
    const retryable = status === 408 || status === 409 || status === 429 || status >= 500
    return new LlmError(`DeepSeek a répondu ${status} : ${error.message}`, retryable, error)
  }
  return new LlmError(`Échec de l'appel DeepSeek : ${String(error)}`, false, error)
}
