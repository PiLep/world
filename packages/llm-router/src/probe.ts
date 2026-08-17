import process from 'node:process'

import { hasApiKey, loadRouterConfig, type Route } from './config.js'
import { formatUsd, isDeepSeekPeak } from './cost.js'
import { LlmRouter } from './index.js'
import { LlmError, TASKS, type Completion, type Provider, type Task } from './types.js'

/**
 * Sonde des fournisseurs de modèles — `pnpm llm:probe`.
 *
 * Pendant du `mc:probe` côté Minecraft : à lancer avant de soupçonner quoi que ce
 * soit d'autre. Elle répond à la seule question qui décide de l'architecture de la
 * phase 2 : **la latence depuis la France laisse-t-elle DeepSeek dans la boucle ?**
 * Le coût, lui, est réglé d'avance — c'est la latence qui tranche.
 *
 * Elle mesure aussi le cache : les appels successifs partagent le même prompt
 * système, donc le prix d'entrée doit s'effondrer dès le deuxième.
 */

const RUNS = Number(process.env.LLM_PROBE_RUNS?.trim() || '3')

/** Scénario de référence : 5 bots, une décision toutes les 10 s. */
const BOTS = 5
const SECONDS_BETWEEN_DECISIONS = 10
const DECISIONS_PER_HOUR = (BOTS * 3_600) / SECONDS_BETWEEN_DECISIONS

/**
 * Prompt système représentatif de ce qu'enverra la boucle de la phase 2 : les
 * capacités réelles du bot et les contraintes mesurées au banc d'essai. Sa taille
 * compte — c'est lui qui doit finir en cache, et Claude ne met rien en cache en
 * dessous de 512 tokens.
 */
const SYSTEM = `Tu pilotes un bot dans un monde Minecraft partagé avec d'autres bots
autonomes. Tu décides d'une seule action à la fois, puis tu observes le résultat.

Actions disponibles :
- goTo(x, y, z)   se rendre à des coordonnées précises
- explore(x, z)   rejoindre un point en surface, quel que soit le relief
- mine(bloc, n)   miner n blocs d'un type donné et ramasser le butin
- follow(pseudo)  suivre un joueur
- stop()          tout interrompre

Fiabilité mesurée de ces actions, à connaître avant de choisir :
- En terrain plat et dégagé, la navigation réussit systématiquement.
- En terrain accidenté, un trajet long échoue une fois sur deux ou davantage. Les
  trajets courts passent presque toujours.
- mine() est fiable quand la cible est proche ; il échoue dès qu'un déplacement
  important est nécessaire pour l'atteindre.
- stop() réussit toujours.

Règles de conduite :
- Préfère toujours une cible proche et dégagée, quitte à enchaîner plusieurs bonds,
  plutôt qu'un unique trajet lointain.
- Un déplacement rend compte de la distance parcourue et de ce qui l'a arrêté :
  sers-t'en pour décider de la suite au lieu de répéter la même tentative.
- Si la même action échoue deux fois de suite, change d'approche.
- Tu n'as pas besoin de justifier longuement : une phrase de raison suffit.`

interface Decision {
  readonly action: string
  readonly reason: string
}

const DECISION_SCHEMA = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['goTo', 'explore', 'mine', 'follow', 'stop'],
      description: "Nom de l'action à exécuter",
    },
    reason: { type: 'string', description: 'Une phrase justifiant le choix' },
  },
  required: ['action', 'reason'],
  additionalProperties: false,
}

const ALLOWED = new Set(['goTo', 'explore', 'mine', 'follow', 'stop'])

/** Validation à la main : trois champs, pas de quoi ajouter une dépendance. */
function parseDecision(value: unknown): Decision {
  if (typeof value !== 'object' || value === null) {
    throw new Error('la réponse n’est pas un objet')
  }
  const { action, reason } = value as Record<string, unknown>
  if (typeof action !== 'string' || !ALLOWED.has(action)) {
    throw new Error(`action inconnue : ${JSON.stringify(action)}`)
  }
  if (typeof reason !== 'string' || reason.length === 0) {
    throw new Error('champ « reason » manquant')
  }
  return { action, reason }
}

const OBSERVATION = `Position 118 71 -240, inventaire vide, jour, terrain boisé et
vallonné. Le trajet précédent vers 180 68 -300 s'est arrêté à 22 blocs du but après
14 blocs parcourus (bloqué par le relief). Un chêne se trouve à 9 blocs au nord.
Que fais-tu ?`

/**
 * Question de fond, celle d'une tâche stratégique : plusieurs bots, des contraintes
 * qui s'opposent, pas de bonne réponse évidente. C'est là que la réflexion doit
 * gagner sa place — sinon elle ne la gagne nulle part.
 */
const STRATEGY = `Quatre bots explorent depuis deux heures. Ce qu'on sait du monde :

- Clairière en 118 71 -240 : plate, dégagée, mais aucun minerai à moins de 200 blocs.
- Flanc de montagne en 310 96 -180 : charbon et fer en surface, relief très accidenté
  (nos mesures y donnent moins d'un déplacement réussi sur trois).
- Rivière en 60 63 -400 : eau et sable, terrain praticable, à 160 blocs de la clairière.
- Forêt dense en 150 78 -290 : bois en abondance, à 60 blocs de la clairière.

Contraintes : les trajets longs échouent souvent, les trajets courts passent presque
toujours. Un bot bloqué reste bloqué jusqu'à intervention. On veut fonder une première
colonie qui puisse grandir, pas seulement survivre.

Où fonder, et dans quel ordre bâtir ? Justifie l'arbitrage entre l'accès aux
ressources et la fiabilité des déplacements.`

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  if (sorted.length === 0) return 0
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

function verdict(task: Task, medianMs: number): string {
  // `strategize` tourne hors de la boucle : sa latence n'est pas un critère, elle
  // est le prix qu'on accepte de payer pour la profondeur de réflexion.
  if (task === 'strategize') return 'hors boucle — la latence ne compte pas ici'
  if (medianMs < 3_000) return 'confortable — tient dans une boucle de décision serrée'
  if (medianMs < 10_000) return 'utilisable — espacer les décisions, planifier par lots'
  return 'trop lent pour la boucle — réserver à la planification hors ligne'
}

function describe(completion: Completion): string {
  const { usage } = completion
  const cached = usage.cachedInputTokens
  const share = cached > 0 ? ` dont ${cached} en cache` : ''
  return (
    `${(completion.latencyMs / 1000).toFixed(2)} s · ` +
    `${usage.inputTokens + cached} entrée${share} · ` +
    `${usage.outputTokens} sortie · ${formatUsd(completion.costUsd)}`
  )
}

/** Un appel de la voie `task`, dans la forme que la boucle utilisera vraiment. */
function callFor(router: LlmRouter, task: Task): Promise<Completion> {
  switch (task) {
    case 'narrate':
      return router.complete({
        task,
        system: SYSTEM,
        messages: [
          {
            role: 'user',
            content:
              'Donne un nom à la clairière située en 118 71 -240, puis une phrase de chronique. Sois bref.',
          },
        ],
      })
    case 'strategize':
      return router.complete({
        task,
        system: SYSTEM,
        messages: [{ role: 'user', content: STRATEGY }],
      })
    default:
      return router.completeJson<Decision>({
        task,
        system: SYSTEM,
        messages: [{ role: 'user', content: OBSERVATION }],
        schema: DECISION_SCHEMA,
        parse: parseDecision,
      })
  }
}

async function probeTask(router: LlmRouter, task: Task, route: Route): Promise<Completion[]> {
  const mode = route.thinking ? `effort ${route.effort}` : 'sans réflexion'
  console.log(`\n▸ ${task} — ${route.provider}, ${mode}, plafond ${route.maxTokens} tokens`)

  // La voie stratégique se compte en dizaines de secondes : la répéter trois fois
  // rendrait la sonde pénible pour une information qu'un ou deux appels donnent.
  const runs = task === 'strategize' ? Math.min(RUNS, 2) : RUNS

  const results: Completion[] = []
  for (let run = 1; run <= runs; run += 1) {
    try {
      const completion = await callFor(router, task)

      results.push(completion)
      const extra = completion.attempts > 1 ? `  ⚠ ${completion.attempts} tentatives` : ''
      console.log(`  ${run}/${runs}  ${describe(completion)}${extra}`)
    } catch (error) {
      const message = error instanceof LlmError ? error.message : String(error)
      console.log(`  ${run}/${runs}  ✗ ${message}`)
    }
  }

  if (results.length > 0) {
    const latencies = results.map((r) => r.latencyMs)
    const med = median(latencies)
    console.log(
      `  médiane ${(med / 1000).toFixed(2)} s ` +
        `(min ${(Math.min(...latencies) / 1000).toFixed(2)} s, ` +
        `max ${(Math.max(...latencies) / 1000).toFixed(2)} s) — ${verdict(task, med)}`,
    )
  }
  return results
}

async function main(): Promise<void> {
  const config = loadRouterConfig()

  console.log('Sonde des fournisseurs de modèles\n')
  console.log(`DeepSeek   ${config.deepseekModel} — ${config.deepseekBaseUrl}`)
  console.log(`Anthropic  ${config.anthropicModel}`)
  console.log(
    `Tarif      DeepSeek en heures ${isDeepSeekPeak() ? 'PLEINES (×2)' : 'creuses'} ` +
      `(pleines : 01h–04h et 06h–10h UTC)`,
  )
  const override =
    config.timeoutOverrideMs !== undefined || config.budgetOverrideMs !== undefined
      ? ' (bornes forcées par l’environnement)'
      : ''
  console.log(`Reprises   ${config.maxRetries}${override}\n`)

  console.log('Routage')
  for (const task of TASKS) {
    const route = config.routes[task]
    const key = hasApiKey(route.provider) ? '✓' : '✗ clé absente'
    const mode = route.thinking ? `effort ${route.effort}` : 'sans réflexion'
    const timeout = config.timeoutOverrideMs ?? route.timeoutMs
    console.log(
      `  ${task.padEnd(10)} → ${route.provider.padEnd(10)} ${mode.padEnd(16)} ` +
        `borne ${String(timeout / 1000).padStart(3)} s  ${key}`,
    )
  }

  const missing = new Set<Provider>()
  for (const task of TASKS) {
    if (!hasApiKey(config.routes[task].provider)) missing.add(config.routes[task].provider)
  }
  if (missing.size > 0) {
    const keys = [...missing].map((p) => (p === 'deepseek' ? 'DEEPSEEK_API_KEY' : 'ANTHROPIC_API_KEY'))
    console.log(`\n⚠ Manque dans .env : ${keys.join(', ')} — les tâches concernées sont ignorées.`)
  }

  const router = new LlmRouter({ log: false })
  const decisions: Completion[] = []

  for (const task of TASKS) {
    const route = config.routes[task]
    if (!hasApiKey(route.provider)) continue
    const results = await probeTask(router, task, route)
    if (task === 'decide') decisions.push(...results)
  }

  const stats = router.stats()
  if (stats.calls === 0) {
    console.log('\nAucun appel abouti : rien à mesurer.')
    process.exitCode = 1
    return
  }

  console.log(`\nTotal      ${stats.calls} appels, ${formatUsd(stats.costUsd)}`)

  if (decisions.length > 0) {
    // Projection sur la voie `decide` uniquement : c'est elle qui porte le volume.
    const perCall = decisions.reduce((sum, d) => sum + d.costUsd, 0) / decisions.length
    const hourly = perCall * DECISIONS_PER_HOUR
    console.log(
      `Projection ${BOTS} bots, une décision / ${SECONDS_BETWEEN_DECISIONS} s ` +
        `= ${DECISIONS_PER_HOUR} décisions/h → ${formatUsd(hourly)}/h, ` +
        `${formatUsd(hourly * 10)} pour une nuit de 10 h`,
    )
    console.log(
      '           (le cache monte en puissance sur une vraie session : ' +
        'cette projection est un plafond)',
    )
  }
}

main().catch((error: unknown) => {
  console.error('\nSonde interrompue :', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
