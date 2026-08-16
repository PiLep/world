import process from 'node:process'

import { createBot, type Bot } from 'mineflayer'

import { BotActions, configurePathfinder, installBotPlugins } from './actions.js'
import { commandNames, registerChatCommands } from './commands.js'
import { loadConfig } from './config.js'

/**
 * Gestionnaire d'agents : un processus, N bots.
 *
 * C'est la forme prévue par l'architecture (cf. `docs/vision.md`) et elle sert dès
 * maintenant : plusieurs bots sur un même monde permettent d'avancer sur des sujets
 * distincts sans que l'un bloque l'autre. Chaque bot a sa propre connexion, sa propre
 * reconnexion et son propre routeur de commandes ; la chute de l'un n'affecte pas
 * les autres.
 */

const config = loadConfig()

const RECONNECT_MIN_MS = 2_000
const RECONNECT_MAX_MS = 30_000
/** Délai laissé au serveur pour accuser réception du `quit` avant de sortir. */
const SHUTDOWN_GRACE_MS = 1_500
/**
 * Écart entre deux connexions au démarrage.
 *
 * Paper refuse deux connexions rapprochées venant de la même adresse
 * (`connection-throttle`, 4 s par défaut) : « Connection throttled! Please wait
 * before reconnecting. » La reconnexion finit par passer, mais on perd plusieurs
 * secondes par bot. Rester au-dessus du seuil évite le rejet.
 */
const STAGGER_MS = 5_000

let shuttingDown = false
const connected = new Map<string, Bot>()

function manage(username: string): void {
  const log = (...parts: unknown[]) => console.log(`[${username}]`, ...parts)
  let reconnectDelay = RECONNECT_MIN_MS

  const connect = (): void => {
    log(`connexion à ${config.host}:${config.port} (${config.version})…`)

    const bot = createBot({
      host: config.host,
      port: config.port,
      username,
      version: config.version,
      // Le serveur tourne en offline-mode : aucun compte Mojang n'est impliqué.
      auth: 'offline',
    })
    connected.set(username, bot)

    installBotPlugins(bot)
    registerChatCommands(bot, new BotActions(bot), config.commandPrefix)

    bot.once('spawn', async () => {
      // `spawn` ne garantit pas que le monde soit chargé : sans cette attente, les
      // premiers `findBlock` et calculs de chemin portent sur des chunks absents.
      await bot.waitForChunksToLoad()
      configurePathfinder(bot)
      reconnectDelay = RECONNECT_MIN_MS

      const { x, y, z } = bot.entity.position
      log(`apparu en ${x.toFixed(0)} ${y.toFixed(0)} ${z.toFixed(0)}`)
      bot.chat(`${username} en ligne. ${config.commandPrefix}help pour la liste.`)
    })

    bot.on('kicked', (reason) => log('expulsé :', reason))
    // Sans ce handler, mineflayer propage l'erreur et tue tout le processus — donc
    // les autres bots avec lui.
    bot.on('error', (error) => log('erreur :', error.message))

    bot.on('end', (reason) => {
      connected.delete(username)
      if (shuttingDown) return

      log(`déconnecté (${reason}), nouvelle tentative dans ${reconnectDelay / 1000} s`)
      setTimeout(connect, reconnectDelay).unref()
      reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS)
    })
  }

  connect()
}

function shutdown(signal: string): void {
  if (shuttingDown) return
  shuttingDown = true

  console.log(`${signal} reçu, déconnexion de ${connected.size} bot(s)…`)
  for (const bot of connected.values()) bot.quit('arrêt demandé')
  setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS)
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => shutdown(signal))
}

console.log(`Serveur   ${config.host}:${config.port} (${config.version})`)
console.log(`Bots      ${config.usernames.join(', ')}`)
console.log(`Commandes ${commandNames.map((name) => config.commandPrefix + name).join(' ')}\n`)

config.usernames.forEach((username, index) => {
  setTimeout(() => manage(username), index * STAGGER_MS)
})
