import process from 'node:process'

import { createBot } from 'mineflayer'

import { configurePathfinder, installBotPlugins } from './actions.js'
import { loadConfig } from './config.js'

/**
 * Sonde de minage — `pnpm mc:mineprobe <bloc> [rayon]`.
 *
 * Née d'un échec qu'on n'arrivait pas à expliquer : cinq campagnes de suite, le bot
 * n'a jamais réussi à casser un `spruce_log`, et le message (« trop long ») ne disait
 * ni où étaient les cibles, ni pourquoi elles résistaient. Trois hypothèses
 * successives — distance, budget, filtres — se sont toutes révélées fausses.
 *
 * Plutôt qu'une quatrième intuition, elle affiche ce que `mine` voit réellement :
 * les cibles retenues, leur hauteur relative, et le verdict de chaque filtre. Le
 * relief se lit alors d'un coup d'œil.
 */

const config = loadConfig()
const blockName = process.argv[2] ?? 'spruce_log'
const radius = Number(process.argv[3] ?? '20')

const bot = createBot({
  host: config.host,
  port: config.port,
  username: config.username,
  version: config.version,
  auth: 'offline',
})

installBotPlugins(bot)

bot.once('spawn', async () => {
  await bot.waitForChunksToLoad()
  configurePathfinder(bot)

  const feet = bot.entity.position
  console.log(
    `Bot en ${feet.x.toFixed(1)} ${feet.y.toFixed(1)} ${feet.z.toFixed(1)}\n` +
      `Recherche de « ${blockName} » à ${radius} blocs\n`,
  )

  const blockType = bot.registry.blocksByName[blockName]
  if (!blockType) {
    console.log(`Bloc inconnu : ${blockName}`)
    bot.quit()
    return
  }

  const found = bot.findBlocks({ matching: blockType.id, maxDistance: radius, count: 40 })
  if (found.length === 0) {
    console.log('Aucune cible trouvée. Le bloc n’est pas dans le rayon.')
    bot.quit()
    return
  }

  console.log(`${found.length} cible(s). Les douze plus proches :\n`)
  console.log('   distance   Δy   position            dégagé')

  for (const pos of found.slice(0, 12)) {
    const distance = pos.offset(0.5, 0.5, 0.5).distanceTo(feet)
    const dy = pos.y - Math.floor(feet.y)

    const exposed = [
      [0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
    ].some(([dx, dyy, dz]) => bot.blockAt(pos.offset(dx!, dyy!, dz!))?.boundingBox === 'empty')

    console.log(
      `   ${distance.toFixed(1).padStart(8)}  ${String(dy).padStart(3)}   ` +
        `${`${pos.x} ${pos.y} ${pos.z}`.padEnd(18)}  ${exposed ? 'oui' : 'NON'}`,
    )
  }

  // Ce qui compte n'est pas la distribution globale mais **ce que `mine`
  // sélectionne** : il prend les plus proches en distance 3D, et rien d'autre.
  // Une première version de cette sonde concluait sur la distribution et disait
  // « la plupart sont accessibles » alors que les trois cibles retenues étaient
  // toutes en pleine hauteur. Regarder la moyenne quand seule la tête compte.
  const selection = found.slice(0, 3)
  const unreachable = selection.filter((pos) => Math.abs(pos.y - Math.floor(feet.y)) > 2)

  console.log(
    `\nSélection réelle de mine (les 3 plus proches) : ` +
      `${unreachable.length} sur ${selection.length} hors d'atteinte depuis le sol.`,
  )
  console.log(
    unreachable.length > 0
      ? '  → le bot ne sait pas grimper. Il tournera autour sans jamais atteindre sa\n' +
          '    cible, jusqu’à expiration du budget. Filtrer les cibles sur la hauteur.'
      : '  → la sélection est atteignable. La cause est ailleurs que la hauteur.',
  )

  const reachable = found.filter((pos) => Math.abs(pos.y - Math.floor(feet.y)) <= 2)
  const nearest = reachable[0]
  console.log(
    `\n${reachable.length} cible(s) sur ${found.length} sont atteignables depuis le sol` +
      (nearest
        ? `, la plus proche en ${nearest.x} ${nearest.y} ${nearest.z}.`
        : '. Aucune : il faut se déplacer.'),
  )

  bot.quit()
})

bot.on('error', (error) => {
  console.error('Erreur :', error.message)
  process.exitCode = 1
})
