import { dirname, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

// src/config.ts et dist/config.js sont à la même profondeur : packages/agents/<dir>.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

try {
  process.loadEnvFile(resolve(repoRoot, '.env'))
} catch {
  // Pas de .env : on retombe sur l'environnement du process (docker, CI…).
}

/** Serveur visé. Suffit au diagnostic, avant même qu'un bot soit configuré. */
export interface ServerTarget {
  readonly host: string
  readonly port: number
}

export interface BotConfig extends ServerTarget {
  /** Version du protocole négociée. Doit être supportée par mineflayer. */
  readonly version: string
  /** Pseudos des bots à faire tourner dans ce processus, dans l'ordre de connexion. */
  readonly usernames: readonly string[]
  /** Premier pseudo — pratique pour les outils mono-bot (sonde, banc d'essai). */
  readonly username: string
  readonly commandPrefix: string
  /**
   * Objectif confié au cerveau, en langage naturel.
   *
   * Absent, les bots se connectent et attendent les commandes du chat — c'est le
   * comportement de la phase 1, qu'on garde pour pouvoir observer sans dépenser
   * d'appels de modèle.
   */
  readonly goal?: string
}

function requireEnv(key: string): string {
  const value = process.env[key]?.trim()
  if (!value) {
    throw new Error(`Variable d'environnement manquante : ${key} (voir .env.example)`)
  }
  return value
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

export function loadServerTarget(): ServerTarget {
  return {
    host: process.env.MC_HOST?.trim() || 'localhost',
    port: envNumber('MC_PORT', 25565),
  }
}

export function loadConfig(): BotConfig {
  // `BOT_USERNAMES` (liste) pilote le gestionnaire d'agents ; `BOT_USERNAME`
  // (singulier) reste accepté pour les outils qui n'ont besoin que d'un bot.
  const declared = process.env.BOT_USERNAMES?.trim() || requireEnv('BOT_USERNAME')
  const usernames = [
    ...new Set(
      declared
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  ]

  if (usernames.length === 0) {
    throw new Error('Aucun pseudo de bot : renseigner BOT_USERNAMES ou BOT_USERNAME.')
  }

  const goal = process.env.BOT_GOAL?.trim()

  return {
    ...loadServerTarget(),
    version: requireEnv('MC_VERSION'),
    usernames,
    username: usernames[0]!,
    commandPrefix: process.env.BOT_COMMAND_PREFIX?.trim() || '!',
    ...(goal ? { goal } : {}),
  }
}
