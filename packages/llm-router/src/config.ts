import { dirname, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import type { Effort, Provider, Task } from './types.js'
import { LlmError } from './types.js'

// src/config.ts et dist/config.js sont à la même profondeur : packages/llm-router/<dir>.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

try {
  process.loadEnvFile(resolve(repoRoot, '.env'))
} catch {
  // Pas de .env : on retombe sur l'environnement du process (docker, CI…).
}

export interface Route {
  readonly provider: Provider
  readonly effort: Effort
  readonly maxTokens: number
  /**
   * Réflexion active. Chez DeepSeek elle l'est par défaut, même en effort `low`,
   * et elle est facturée **et décomptée** comme de la sortie : c'est elle qui
   * dimensionne `maxTokens`. La couper rend `decide` nettement plus rapide et
   * moins cher, au prix de la qualité de décision — `pnpm llm:probe` chiffre
   * l'arbitrage, `LLM_DECIDE_THINKING=off` le bascule.
   */
  readonly thinking: boolean
  /**
   * Borne d'un appel de cette voie. **Par voie et non globale** : mesuré, `decide`
   * répond en 1,3 s quand `strategize` prend 97 à 161 s. Une borne unique est donc
   * forcément fausse pour l'une des deux — trop lâche pour la boucle chaude, ou
   * assez serrée pour tuer la voie stratégique.
   */
  readonly timeoutMs: number
  /** Borne de l'appel entier, reprises comprises. */
  readonly budgetMs: number
}

/**
 * Table de routage — le cœur de la décision documentée dans
 * [`docs/sources-externes.md`](../../../docs/sources-externes.md).
 *
 * DeepSeek Flash absorbe le volume (≈ 50× moins cher que Claude en sortie), Claude
 * garde le qualitatif rare, où la différence se voit vraiment. Ça inverse la
 * répartition prévue à l'origine dans la spec — le modèle local n'y figure plus,
 * faute de VRAM et parce que DeepSeek lui a pris son seul argument, le coût.
 *
 * Les plafonds sont larges à dessein : chez les deux fournisseurs la réflexion est
 * facturée et décomptée comme de la sortie, donc un plafond serré tronque la
 * réponse au lieu de faire des économies. Mesuré : à 1 024 tokens, `decide`
 * échouait une fois sur deux — la réflexion consommait le budget et le json
 * sortait coupé en plein milieu.
 */
export const ROUTES: Record<Task, Route> = {
  decide: {
    provider: 'deepseek',
    effort: 'low',
    maxTokens: 4_096,
    thinking: false,
    // Mesuré à 1,3 s : 15 s laisse dix fois la marge et coupe court à tout le reste.
    timeoutMs: 15_000,
    budgetMs: 30_000,
  },
  plan: {
    provider: 'deepseek',
    effort: 'high',
    maxTokens: 8_192,
    thinking: true,
    // Mesuré entre 3,4 s et 37 s : très variable, d'où une borne large.
    timeoutMs: 90_000,
    budgetMs: 150_000,
  },
  strategize: {
    provider: 'deepseek',
    effort: 'max',
    maxTokens: 32_768,
    thinking: true,
    // Hors boucle : la latence ne coûte rien, donc on prend tout l'effort
    // disponible. Mesuré entre 97 s et 161 s — la borne de 60 s qui servait
    // partout auparavant aurait tué cette voie à chaque appel.
    timeoutMs: 300_000,
    budgetMs: 420_000,
  },
  narrate: {
    provider: 'anthropic',
    effort: 'high',
    maxTokens: 8_192,
    thinking: true,
    timeoutMs: 120_000,
    budgetMs: 180_000,
  },
}

/**
 * Table effective : `ROUTES`, avec la bascule d'environnement appliquée.
 *
 * `LLM_DECIDE_THINKING=on` rallume la réflexion sur la voie chaude. Mesuré au
 * 16/08/2026 depuis la France, sur 5 appels : **0,98 s de médiane sans réflexion
 * contre 8,95 s avec**, et une variance qui s'effondre (0,93–1,09 s contre
 * 3,8–16,9 s). Pour un choix contraint entre cinq actions, la réflexion n'apportait
 * rien et rendait la boucle inutilisable.
 */
function resolveRoutes(): Record<Task, Route> {
  if (process.env.LLM_DECIDE_THINKING?.trim() !== 'on') return ROUTES
  return { ...ROUTES, decide: { ...ROUTES.decide, thinking: true } }
}

export interface RouterConfig {
  /** Table de routage effective, bascules d'environnement comprises. */
  readonly routes: Record<Task, Route>
  readonly deepseekModel: string
  readonly deepseekBaseUrl: string
  readonly anthropicModel: string
  /**
   * Écrase la borne par appel de **toutes** les voies. Sert aux expérimentations
   * (`LLM_TIMEOUT_MS=180000 pnpm llm:probe`) ; en régime normal les bornes de
   * `ROUTES` sont les bonnes, parce qu'elles sont calées sur les mesures.
   */
  readonly timeoutOverrideMs?: number
  /**
   * Idem pour la borne de l'appel entier — l'équivalent de `TRAVEL_BUDGET_MS` côté
   * déplacement. Sans borne, une voie lente bloquerait la boucle du bot.
   */
  readonly budgetOverrideMs?: number
  /** Reprises sur erreur transitoire, en plus de la tentative initiale. */
  readonly maxRetries: number
  /** Trace une ligne par appel (modèle, latence, tokens, coût). */
  readonly log: boolean
}

function envNumber(key: string, fallback: number): number {
  const raw = process.env[key]?.trim()
  if (!raw) return fallback
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${key} doit être un entier positif, reçu : ${raw}`)
  }
  return parsed
}

function envOptionalNumber(key: string): number | undefined {
  const raw = process.env[key]?.trim()
  if (!raw) return undefined
  return envNumber(key, 0)
}

export function loadRouterConfig(): RouterConfig {
  return {
    routes: resolveRoutes(),
    deepseekModel: process.env.LLM_DEEPSEEK_MODEL?.trim() || 'deepseek-v4-flash',
    deepseekBaseUrl: process.env.LLM_DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com',
    anthropicModel: process.env.LLM_ANTHROPIC_MODEL?.trim() || 'claude-opus-5',
    ...(envOptionalNumber('LLM_TIMEOUT_MS') !== undefined
      ? { timeoutOverrideMs: envOptionalNumber('LLM_TIMEOUT_MS') }
      : {}),
    ...(envOptionalNumber('LLM_BUDGET_MS') !== undefined
      ? { budgetOverrideMs: envOptionalNumber('LLM_BUDGET_MS') }
      : {}),
    maxRetries: envNumber('LLM_MAX_RETRIES', 2),
    log: process.env.LLM_LOG?.trim() !== 'off',
  }
}

/**
 * Clé d'un fournisseur, réclamée seulement à l'usage.
 *
 * Exiger les deux au démarrage empêcherait de travailler avec un seul fournisseur
 * configuré — or c'est exactement ce qu'on fait pendant qu'on évalue DeepSeek.
 */
export function requireApiKey(provider: Provider): string {
  const key = provider === 'deepseek' ? 'DEEPSEEK_API_KEY' : 'ANTHROPIC_API_KEY'
  const value = process.env[key]?.trim()
  if (!value) {
    throw new LlmError(`Variable d'environnement manquante : ${key} (voir .env.example)`, false)
  }
  return value
}

/** Un fournisseur est-il utilisable ? Sert à la sonde, qui ne doit pas planter. */
export function hasApiKey(provider: Provider): boolean {
  const key = provider === 'deepseek' ? 'DEEPSEEK_API_KEY' : 'ANTHROPIC_API_KEY'
  return Boolean(process.env[key]?.trim())
}
