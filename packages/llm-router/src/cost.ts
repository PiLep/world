import type { Completion, Provider, Task, Usage } from './types.js'

/**
 * Tarification et comptabilité.
 *
 * La convention du projet impose que le routeur porte le logging tokens/coûts :
 * sans chiffre, on ne saura jamais ce que coûte une nuit de simulation, et on
 * n'aura aucune base pour arbitrer entre les modèles.
 */

/** Prix en dollars par million de tokens. */
interface Rates {
  readonly input: number
  readonly cachedInput: number
  readonly cacheWrite: number
  readonly output: number
}

/**
 * Relevé le 16/08/2026.
 *
 * ⚠️ Ces tarifs DeepSeek sont ceux **en vigueur jusqu'au 16/08/2026 15h59 UTC**. À
 * partir de 16h00 UTC s'applique une grille heures pleines / heures creuses dont le
 * tarif creux de base n'était pas publié au moment du relevé. On prend donc ces
 * valeurs comme base creuse : **c'est la seule constante à corriger** une fois le
 * tarif officiel connu. Voir `docs/sources-externes.md`.
 */
const DEEPSEEK_OFF_PEAK: Rates = {
  input: 0.14,
  cachedInput: 0.0028,
  // DeepSeek ne surfacture pas l'écriture en cache : elle est au prix d'entrée.
  cacheWrite: 0.14,
  output: 0.28,
}

/** Claude Opus 5 : lecture de cache à 0,1×, écriture à 1,25× (TTL 5 min). */
const ANTHROPIC_RATES: Rates = {
  input: 5.0,
  cachedInput: 0.5,
  cacheWrite: 6.25,
  output: 25.0,
}

/**
 * Plages horaires pleines de DeepSeek, en heures UTC (début inclus, fin exclue) :
 * 01h–04h et 06h–10h UTC, soit 03h–06h et 08h–12h à Paris en été. Une simulation
 * nocturne française chevauche la première.
 */
const DEEPSEEK_PEAK_HOURS_UTC: readonly (readonly [number, number])[] = [
  [1, 4],
  [6, 10],
]

/** Multiplicateur appliqué au tarif creux pendant les heures pleines. */
const DEEPSEEK_PEAK_MULTIPLIER = 2

export function isDeepSeekPeak(at: Date = new Date()): boolean {
  const hour = at.getUTCHours()
  return DEEPSEEK_PEAK_HOURS_UTC.some(([from, to]) => hour >= from && hour < to)
}

function ratesFor(provider: Provider, at: Date): Rates {
  if (provider === 'anthropic') return ANTHROPIC_RATES
  if (!isDeepSeekPeak(at)) return DEEPSEEK_OFF_PEAK

  const k = DEEPSEEK_PEAK_MULTIPLIER
  return {
    input: DEEPSEEK_OFF_PEAK.input * k,
    cachedInput: DEEPSEEK_OFF_PEAK.cachedInput * k,
    cacheWrite: DEEPSEEK_OFF_PEAK.cacheWrite * k,
    output: DEEPSEEK_OFF_PEAK.output * k,
  }
}

export function estimateCostUsd(provider: Provider, usage: Usage, at: Date = new Date()): number {
  const rates = ratesFor(provider, at)
  return (
    (usage.inputTokens * rates.input +
      usage.cachedInputTokens * rates.cachedInput +
      usage.cacheWriteTokens * rates.cacheWrite +
      usage.outputTokens * rates.output) /
    1_000_000
  )
}

export interface LedgerEntry {
  readonly calls: number
  readonly costUsd: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly totalLatencyMs: number
}

export interface LedgerSnapshot {
  readonly calls: number
  readonly costUsd: number
  readonly byTask: Readonly<Partial<Record<Task, LedgerEntry>>>
  readonly byModel: Readonly<Record<string, LedgerEntry>>
}

const EMPTY_ENTRY: LedgerEntry = {
  calls: 0,
  costUsd: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  totalLatencyMs: 0,
}

function accumulate(entry: LedgerEntry, completion: Completion): LedgerEntry {
  return {
    calls: entry.calls + 1,
    costUsd: entry.costUsd + completion.costUsd,
    inputTokens: entry.inputTokens + completion.usage.inputTokens,
    cachedInputTokens: entry.cachedInputTokens + completion.usage.cachedInputTokens,
    outputTokens: entry.outputTokens + completion.usage.outputTokens,
    totalLatencyMs: entry.totalLatencyMs + completion.latencyMs,
  }
}

/** Cumul des appels du processus. Remis à zéro à chaque démarrage : c'est voulu. */
export class Ledger {
  private readonly byTask = new Map<Task, LedgerEntry>()
  private readonly byModel = new Map<string, LedgerEntry>()

  record(completion: Completion): void {
    this.byTask.set(
      completion.task,
      accumulate(this.byTask.get(completion.task) ?? EMPTY_ENTRY, completion),
    )
    this.byModel.set(
      completion.model,
      accumulate(this.byModel.get(completion.model) ?? EMPTY_ENTRY, completion),
    )
  }

  snapshot(): LedgerSnapshot {
    let calls = 0
    let costUsd = 0
    for (const entry of this.byModel.values()) {
      calls += entry.calls
      costUsd += entry.costUsd
    }
    return {
      calls,
      costUsd,
      byTask: Object.fromEntries(this.byTask) as Partial<Record<Task, LedgerEntry>>,
      byModel: Object.fromEntries(this.byModel),
    }
  }
}

/** Coût lisible : en dessous du centime, les décimales comptent. */
export function formatUsd(amount: number): string {
  if (amount === 0) return '$0'
  if (amount < 0.01) return `$${amount.toFixed(6)}`
  return `$${amount.toFixed(4)}`
}

/**
 * Projette un coût horaire à partir des appels déjà mesurés.
 *
 * L'intérêt n'est pas la précision comptable mais l'ordre de grandeur : savoir si
 * une nuit de simulation coûte des centimes ou des dizaines d'euros.
 */
export function projectHourlyUsd(snapshot: LedgerSnapshot, callsPerHour: number): number {
  if (snapshot.calls === 0) return 0
  return (snapshot.costUsd / snapshot.calls) * callsPerHour
}
