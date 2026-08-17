/**
 * Vocabulaire partagé du routeur.
 *
 * Les deux fournisseurs sont réduits à cette forme commune : l'appelant décrit ce
 * qu'il veut (`Task`), jamais chez qui il veut l'obtenir.
 */

/**
 * Nature de la demande. C'est le seul levier de routage exposé aux bots : ils
 * décrivent leur besoin, le routeur choisit le modèle, l'effort et la réflexion.
 *
 * Les quatre voies correspondent à **quatre horloges**, et c'est la fréquence qui
 * détermine tout le reste — un appel mille fois par heure et un appel toutes les
 * dix minutes n'ont ni les mêmes contraintes de latence ni le même budget :
 *
 * - `decide`    — que fait le bot maintenant ? ~1 s, dans la boucle, très fréquent.
 * - `plan`      — sortir d'un blocage, découper un objectif. Quelques secondes, à la
 *                 demande, quand une action a échoué.
 * - `strategize`— choix de fond : où fonder, quoi bâtir, dans quel ordre. **Hors de
 *                 la boucle**, donc la latence ne compte pas et la réflexion est
 *                 poussée au maximum.
 * - `narrate`   — nommer un lieu, écrire une page d'histoire. Rare, qualitatif.
 */
export type Task = 'decide' | 'plan' | 'strategize' | 'narrate'

export const TASKS: readonly Task[] = ['decide', 'plan', 'strategize', 'narrate']

export type Provider = 'deepseek' | 'anthropic'

/** Niveaux communs aux deux fournisseurs (DeepSeek : low/high/max). */
export type Effort = 'low' | 'high' | 'max'

export interface Message {
  readonly role: 'user' | 'assistant'
  readonly content: string
}

export interface CompletionRequest {
  readonly task: Task
  /**
   * Contexte stable (règles du monde, capacités du bot, personnalité).
   *
   * Placé en tête chez les deux fournisseurs pour être mis en cache : c'est ce qui
   * fait passer l'entrée de 0,14 $ à 0,0028 $ le million chez DeepSeek. Le corollaire
   * est qu'il ne doit **pas** contenir d'horodatage ni de position : tout ce qui
   * change à chaque appel va dans `messages`, sinon le cache ne sert à rien.
   */
  readonly system: string
  readonly messages: readonly Message[]
  /** Plafond de sortie. Il inclut la réflexion : ne pas le serrer. */
  readonly maxTokens?: number
}

export interface JsonCompletionRequest<T> extends CompletionRequest {
  /**
   * Forme attendue, en JSON Schema. Claude l'applique nativement ; DeepSeek ne sait
   * pas le faire et le reçoit décrit dans le prompt (cf. `deepseek.ts`).
   */
  readonly schema: Record<string, unknown>
  /**
   * Valide et affine la réponse. Lever ici déclenche une nouvelle tentative, avec
   * le message d'erreur renvoyé au modèle.
   *
   * C'est la seule garantie réelle de conformité : côté DeepSeek le schéma n'est
   * qu'une suggestion, et l'API peut même renvoyer un contenu vide.
   */
  readonly parse: (value: unknown) => T
}

export interface Usage {
  /** Tokens d'entrée facturés plein tarif. */
  readonly inputTokens: number
  /** Tokens d'entrée servis par le cache, très largement moins chers. */
  readonly cachedInputTokens: number
  /** Tokens d'entrée écrits dans le cache (Claude les surfacture ; DeepSeek non). */
  readonly cacheWriteTokens: number
  /** Sortie visible **et** réflexion : les deux sont facturées au même prix. */
  readonly outputTokens: number
}

export const EMPTY_USAGE: Usage = {
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
}

export interface Completion {
  readonly text: string
  readonly task: Task
  readonly provider: Provider
  readonly model: string
  readonly usage: Usage
  readonly costUsd: number
  /** Mesuré de bout en bout, réseau compris — c'est ce que subit la boucle du bot. */
  readonly latencyMs: number
  /** Nombre d'appels réellement émis, reprises comprises. */
  readonly attempts: number
}

export interface JsonCompletion<T> extends Completion {
  readonly data: T
}

/**
 * Échec d'un appel de modèle.
 *
 * `retryable` distingue ce qui vaut une reprise (429, 5xx, coupure réseau) de ce
 * qui n'en vaut pas (clé absente, requête malformée). La boucle du bot n'a pas à
 * connaître les codes HTTP de deux fournisseurs.
 */
export class LlmError extends Error {
  override readonly name = 'LlmError'

  constructor(
    message: string,
    readonly retryable: boolean,
    override readonly cause?: unknown,
  ) {
    super(message)
  }
}
