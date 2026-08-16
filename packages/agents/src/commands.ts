import type { Bot } from 'mineflayer'

import { ActionError, BotActions, isPathInterrupted, type TravelResult } from './actions.js'

/**
 * Pilotage du bot par le chat Minecraft (phase 1).
 *
 * Sert de banc d'essai manuel pour les actions que la boucle LLM appellera en
 * phase 2 : si une action ne marche pas au clavier, elle ne marchera pas non plus
 * pilotée par un modèle.
 */

interface CommandContext {
  readonly bot: Bot
  readonly actions: BotActions
  readonly sender: string
  readonly args: readonly string[]
  readonly reply: (message: string) => void
}

interface Command {
  readonly usage: string
  readonly description: string
  readonly run: (ctx: CommandContext) => void | Promise<void>
}

/** Rend compte d'un déplacement, y compris quand il n'a pas abouti. */
function describeTravel(trip: TravelResult): string {
  if (trip.arrived) return 'Arrivé.'
  return `Je me suis arrêté à ${trip.remaining} blocs du but (${trip.travelled} parcourus) — ${trip.stoppedBy}`
}

/** Limite du chat Minecraft ; au-delà le serveur rejette le message. */
const MAX_CHAT_LENGTH = 256

const COMMANDS: Record<string, Command> = {
  help: {
    usage: 'help',
    description: 'liste les commandes',
    run: ({ reply }) => {
      for (const [name, cmd] of Object.entries(COMMANDS)) {
        reply(`${name} — ${cmd.description} (${cmd.usage})`)
      }
    },
  },

  pos: {
    usage: 'pos',
    description: 'donne ma position',
    run: ({ bot, reply }) => {
      const { x, y, z } = bot.entity.position
      reply(`Je suis en ${x.toFixed(0)} ${y.toFixed(0)} ${z.toFixed(0)}.`)
    },
  },

  come: {
    usage: 'come',
    description: 'me faire venir vers toi',
    run: async ({ actions, sender, reply }) => {
      reply(`J'arrive, ${sender}.`)
      const trip = await actions.goToPlayer(sender)
      reply(trip.arrived ? 'Me voilà.' : describeTravel(trip))
    },
  },

  goto: {
    usage: 'goto <x> <y> <z>',
    description: 'aller à des coordonnées',
    run: async ({ actions, args, reply }) => {
      const [x, y, z] = parseCoords(args)
      reply(`En route vers ${x} ${y} ${z}.`)
      reply(describeTravel(await actions.goTo(x, y, z)))
    },
  },

  explore: {
    usage: 'explore <x> <z>',
    description: 'aller vers un point, quel que soit le relief',
    run: async ({ actions, args, reply }) => {
      if (args.length < 2) throw new ActionError('Usage : explore <x> <z>')
      const [x, z] = args.slice(0, 2).map(Number)
      if (!Number.isFinite(x) || !Number.isFinite(z)) {
        throw new ActionError('Coordonnées invalides. Ex : explore 200 -150')
      }
      reply(`Je pars vers ${x} ${z}.`)
      reply(describeTravel(await actions.explore(x!, z!)))
    },
  },

  follow: {
    usage: 'follow [pseudo]',
    description: 'te suivre (ou suivre quelqu’un)',
    run: ({ actions, args, sender, reply }) => {
      const target = args[0] ?? sender
      actions.follow(target)
      reply(`Je suis ${target}. « stop » pour arrêter.`)
    },
  },

  mine: {
    usage: 'mine <bloc> [nombre]',
    description: 'miner un type de bloc',
    run: async ({ actions, args, reply }) => {
      const blockName = args[0]
      if (!blockName) throw new ActionError('Il me faut un nom de bloc. Ex : mine oak_log 3')

      const count = args[1] === undefined ? 1 : Number(args[1])
      if (!Number.isInteger(count) || count < 1 || count > 64) {
        throw new ActionError('Le nombre doit être un entier entre 1 et 64.')
      }

      reply(`Je cherche ${count} × ${blockName}…`)
      const mined = await actions.mine(blockName, count)
      reply(
        mined < count
          ? `${mined} × ${blockName} sur ${count} — les autres sont hors d'atteinte.`
          : `${mined} × ${blockName} miné${mined > 1 ? 's' : ''}.`,
      )
    },
  },

  stop: {
    usage: 'stop',
    description: 'tout arrêter',
    run: ({ actions, reply }) => {
      actions.stop()
      reply('Je m’arrête.')
    },
  },
}

function parseCoords(args: readonly string[]): [number, number, number] {
  if (args.length < 3) throw new ActionError('Usage : goto <x> <y> <z>')
  const coords = args.slice(0, 3).map(Number)
  if (coords.some((n) => !Number.isFinite(n))) {
    throw new ActionError('Coordonnées invalides. Ex : goto 100 64 -200')
  }
  return coords as [number, number, number]
}

export function registerChatCommands(bot: Bot, actions: BotActions, prefix: string): void {
  /** Commande en cours : la suivante l'interrompt plutôt que d'être refusée. */
  let running: Promise<void> = Promise.resolve()

  const reply = (message: string) => {
    bot.chat(message.slice(0, MAX_CHAT_LENGTH))
  }

  bot.on('chat', (sender, message) => {
    if (sender === bot.username) return
    if (!message.startsWith(prefix)) return

    const [name, ...args] = message.slice(prefix.length).trim().split(/\s+/)
    if (!name) return

    const command = COMMANDS[name.toLowerCase()]
    if (!command) {
      reply(`Commande inconnue : ${name}. Essaie ${prefix}help.`)
      return
    }

    // Toute nouvelle commande annule la précédente ; `running` sert seulement à
    // enchaîner proprement, sans laisser de rejet non capturé derrière.
    actions.stop()
    const previous = running
    running = (async () => {
      await previous.catch(() => {})
      try {
        await command.run({ bot, actions, sender, args, reply })
      } catch (error) {
        // Commande remplacée par une plus récente : silence, c'est voulu.
        if (isPathInterrupted(error)) return
        if (error instanceof ActionError) {
          reply(error.message)
          return
        }
        console.error(`[${bot.username}] échec de « ${name} » :`, error)
        reply(`Je n'ai pas réussi : ${name}.`)
      }
    })()
  })
}

export const commandNames = Object.keys(COMMANDS)
