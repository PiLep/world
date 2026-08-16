import process from 'node:process'

import { createBot, type Bot } from 'mineflayer'
import { Vec3 } from 'vec3'

import { ActionError, BotActions, configurePathfinder, installBotPlugins } from './actions.js'
import { loadConfig } from './config.js'

/**
 * Banc d'essai des actions de base (`pnpm mc:selftest`).
 *
 * Chaque action doit devenir un outil appelable par un LLM. Un outil n'est
 * utilisable que si l'on connaît son taux de réussite et si ses échecs sont
 * explicites : ce script mesure les deux, sur le serveur réellement visé.
 *
 * Il modifie le monde (il creuse). À lancer sur le bac à sable ou sur une zone
 * dont on se moque, jamais sur un monde auquel on tient.
 */

class Skipped extends Error {}

interface Attempt {
  readonly ok: boolean
  readonly skipped?: boolean
  readonly seconds: number
  readonly detail: string
}

interface Scenario {
  readonly name: string
  readonly runs: number
  /** Retourne un détail lisible en cas de succès ; lève en cas d'échec. */
  readonly run: (bot: Bot, actions: BotActions) => Promise<string>
}

const config = loadConfig()
const REPEATS = Number(process.env.SELFTEST_RUNS ?? 3)

/**
 * Cible posée à une distance voulue, en sondant la colonne pour trouver la surface.
 *
 * `findBlocks` ne rend que les blocs les plus proches : en terrain dense ses 400
 * premiers résultats tiennent dans un rayon de cinq blocs, et toute cible lointaine
 * était déclarée introuvable — un défaut du banc d'essai, pas du bot.
 */
function groundTargetNear(bot: Bot, minDistance: number, maxDistance: number) {
  const origin = bot.entity.position

  for (let attempt = 0; attempt < 24; attempt++) {
    const angle = (attempt / 24) * Math.PI * 2
    const distance = minDistance + (maxDistance - minDistance) / 2
    const x = Math.round(origin.x + Math.cos(angle) * distance)
    const z = Math.round(origin.z + Math.sin(angle) * distance)

    // Descendre depuis le ciel jusqu'au premier bloc plein : c'est la surface.
    for (let y = Math.min(origin.y + 12, 200); y > origin.y - 20; y--) {
      const block = bot.blockAt(new Vec3(x, y, z))
      const above = bot.blockAt(new Vec3(x, y + 1, z))
      const head = bot.blockAt(new Vec3(x, y + 2, z))
      if (
        block?.boundingBox === 'block' &&
        above?.boundingBox === 'empty' &&
        head?.boundingBox === 'empty'
      ) {
        return block.position
      }
    }
  }
  return null
}

const SCENARIOS: Scenario[] = [
  {
    name: 'goTo court (~8 blocs)',
    runs: REPEATS,
    run: async (bot, actions) => {
      const target = groundTargetNear(bot, 5, 10)
      if (!target) throw new ActionError('aucune cible proche')
      const trip = await actions.goTo(target.x, target.y + 1, target.z, 2)
      if (!trip.arrived) throw new ActionError(`${trip.travelled} blocs — ${trip.stoppedBy}`)
      return `à ${bot.entity.position.distanceTo(target).toFixed(1)} blocs de la cible`
    },
  },
  {
    name: 'goTo moyen (~24 blocs)',
    runs: REPEATS,
    run: async (bot, actions) => {
      const target = groundTargetNear(bot, 18, 28)
      if (!target) throw new ActionError('aucune cible à cette distance')
      const trip = await actions.goTo(target.x, target.y + 1, target.z, 2)
      if (!trip.arrived) throw new ActionError(`${trip.travelled} blocs — ${trip.stoppedBy}`)
      return `à ${bot.entity.position.distanceTo(target).toFixed(1)} blocs de la cible`
    },
  },
  {
    name: 'explore (colonne à 18 blocs)',
    runs: REPEATS,
    run: async (bot, actions) => {
      const origin = bot.entity.position.clone()
      const angle = Math.random() * Math.PI * 2
      const x = Math.round(origin.x + Math.cos(angle) * 18)
      const z = Math.round(origin.z + Math.sin(angle) * 18)
      const trip = await actions.explore(x, z, 3)
      if (!trip.arrived) throw new ActionError(`${trip.travelled} blocs — ${trip.stoppedBy}`)
      return `déplacé de ${origin.distanceTo(bot.entity.position).toFixed(1)} blocs`
    },
  },
  {
    name: 'mine sol ×2',
    runs: REPEATS,
    run: async (bot, actions) => {
      const name = ['grass_block', 'dirt', 'sand', 'stone'].find(
        (candidate) =>
          bot.registry.blocksByName[candidate] &&
          bot.findBlocks({
            matching: bot.registry.blocksByName[candidate]!.id,
            maxDistance: 24,
            count: 1,
          }).length > 0,
      )
      if (!name) throw new Skipped('aucun bloc de sol ici')

      const before = snapshot(bot)
      const mined = await actions.mine(name, 2)
      const gained = gainedSince(before, bot)
      if (mined !== 2) throw new ActionError(`${mined}/2 minés`)
      // Un bloc cassé mais non ramassé est un échec : l'outil doit rendre du butin.
      if (gained < mined) throw new ActionError(`${mined} cassés mais ${gained} ramassés`)
      return `${mined} × ${name}, ${gained} en poche`
    },
  },
  {
    name: 'mine bûche ×1',
    runs: REPEATS,
    run: async (bot, actions) => {
      const name = Object.keys(bot.registry.blocksByName).find(
        (candidate) =>
          candidate.endsWith('_log') &&
          bot.findBlocks({
            matching: bot.registry.blocksByName[candidate]!.id,
            maxDistance: 32,
            count: 1,
          }).length > 0,
      )
      if (!name) throw new Skipped('aucune bûche ici')

      const before = snapshot(bot)
      const mined = await actions.mine(name, 1)
      const gained = gainedSince(before, bot)
      if (gained < mined) throw new ActionError(`${mined} cassée mais ${gained} ramassée`)
      return `${mined} × ${name}, ${gained} en poche`
    },
  },
  {
    name: 'stop interrompt un trajet',
    runs: 1,
    run: async (bot, actions) => {
      const target = groundTargetNear(bot, 20, 30)
      if (!target) throw new ActionError('aucune cible à cette distance')

      const journey = actions.goTo(target.x, target.y + 1, target.z, 2).catch(() => undefined)
      await sleep(1200)
      actions.stop()
      await journey
      await sleep(800)

      // La propriété qui compte est celle-ci, et elle vaut que le bot ait eu le temps
      // de démarrer ou non : après `stop`, plus de trajet en cours ni d'objectif actif.
      // Exiger qu'il soit encore en route rendait le test dépendant de sa vitesse.
      if (bot.pathfinder.isMoving()) throw new ActionError('toujours en mouvement après stop')
      if (bot.pathfinder.goal !== null) throw new ActionError('objectif encore actif après stop')
      return 'arrêt net'
    },
  },
]

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/**
 * Photo de l'inventaire par type d'objet.
 *
 * Compter le total confond tout : une variation venue d'ailleurs — un objet consommé,
 * un empilement réorganisé — était lue comme un butin négatif et faisait échouer un
 * minage pourtant réussi. Ce qui compte est qu'un type ait augmenté.
 */
const snapshot = (bot: Bot): Map<string, number> => {
  const counts = new Map<string, number>()
  for (const item of bot.inventory.items()) {
    counts.set(item.name, (counts.get(item.name) ?? 0) + item.count)
  }
  return counts
}

/** Total des objets dont la quantité a augmenté depuis la photo. */
const gainedSince = (before: Map<string, number>, bot: Bot): number => {
  let gained = 0
  for (const [name, count] of snapshot(bot)) {
    const delta = count - (before.get(name) ?? 0)
    if (delta > 0) gained += delta
  }
  return gained
}

async function main() {
  const bot = createBot({
    host: config.host,
    port: config.port,
    username: config.username,
    version: config.version,
    auth: 'offline',
  })
  installBotPlugins(bot)
  bot.on('error', (error) => console.error('erreur :', error.message))

  await new Promise<void>((resolve) => bot.once('spawn', () => resolve()))

  // Fenêtre laissée à un opérateur pour replacer le bot avant la campagne. Mesurer
  // toujours depuis le même secteur, que les essais précédents ont criblé de trous,
  // fausse le résultat : le terrain devient de plus en plus hostile à chaque passage.
  const warmup = Number(process.env.SELFTEST_WARMUP_MS ?? 0)
  if (warmup > 0) {
    console.log(`PRÊT — ${warmup / 1000}s pour repositionner le bot`)
    await new Promise((resolve) => setTimeout(resolve, warmup))
  }

  await bot.waitForChunksToLoad()
  configurePathfinder(bot)

  // Surface de diagnostic documentée du pathfinder : dit pourquoi un trajet échoue.
  const pathStatus: Record<string, number> = {}
  const pathResets: Record<string, number> = {}
  bot.on('path_update', (result: { status: string }) => {
    pathStatus[result.status] = (pathStatus[result.status] ?? 0) + 1
  })
  bot.on('path_reset', (reason: string) => {
    pathResets[reason] = (pathResets[reason] ?? 0) + 1
  })

  const actions = new BotActions(bot)
  console.log(`Banc d'essai sur ${config.host}:${config.port} (${config.version})`)

  // Un bot enterré n'a de chemin nulle part : mesurer dans cet état ne dit rien.
  if (!actions.hasSkyAccess()) {
    const dug = await actions.escapeIfTrapped().catch(() => 0)
    console.log(`Bot enterré au départ — ${dug} bloc(s) percé(s) pour remonter.`)
  }
  const { x, y, z } = bot.entity.position
  console.log(`Départ ${x.toFixed(0)} ${y.toFixed(0)} ${z.toFixed(0)} — ciel ${actions.hasSkyAccess() ? 'dégagé' : 'BOUCHÉ'}\n`)

  const results = new Map<string, Attempt[]>()

  for (const scenario of SCENARIOS) {
    const attempts: Attempt[] = []
    for (let run = 0; run < scenario.runs; run++) {
      const started = Date.now()
      try {
        const detail = await scenario.run(bot, actions)
        attempts.push({ ok: true, seconds: (Date.now() - started) / 1000, detail })
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        const skipped = error instanceof Skipped
        attempts.push({ ok: false, skipped, seconds: (Date.now() - started) / 1000, detail })
      }
      actions.stop()
      await sleep(500)
    }
    results.set(scenario.name, attempts)

    const applicable = attempts.filter((a) => !a.skipped)
    const passed = applicable.filter((a) => a.ok).length
    const mark = applicable.length === 0 ? '–' : passed === applicable.length ? '✓' : '✗'
    const score = applicable.length === 0 ? 'non applicable ici' : `${passed}/${applicable.length}`
    console.log(`${mark} ${scenario.name} — ${score}`)
    for (const attempt of attempts) {
      const icon = attempt.skipped ? '–' : attempt.ok ? '·' : '!'
      console.log(`    ${icon} ${attempt.seconds.toFixed(0)}s  ${attempt.detail}`)
    }
  }

  const all = [...results.values()].flat().filter((a) => !a.skipped)
  const passed = all.filter((a) => a.ok).length
  console.log(`\nTOTAL ${passed}/${all.length}`)
  console.log('path_update :', JSON.stringify(pathStatus))
  console.log('path_reset  :', JSON.stringify(pathResets))

  bot.quit()
  process.exit(passed === all.length ? 0 : 1)
}

await main()
