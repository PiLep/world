import process from 'node:process'

import minecraftData from 'minecraft-data'
// Même piège que `goals` dans actions.ts : `ping` n'est pas repéré comme export
// nommé par l'interop CJS→ESM de Node. Les types, eux, s'importent normalement.
import mcProtocol from 'minecraft-protocol'
import type { NewPingResult, OldPingResult } from 'minecraft-protocol'
import mineflayer from 'mineflayer'

const { ping } = mcProtocol
/** Liste que mineflayer applique lui-même — l'autorité finale. */
const { testedVersions } = mineflayer
const latestTestedVersion = testedVersions[testedVersions.length - 1]!

import { loadServerTarget } from './config.js'

/**
 * Diagnostic de compatibilité du serveur visé (`pnpm mc:probe`).
 *
 * Le couplage mineflayer ↔ version de Minecraft est le point le plus fragile du
 * projet, et l'échec en aval est illisible : un serveur trop récent produit une
 * déconnexion sans explication. Ce script rend le verdict explicite, avant de
 * chercher la panne ailleurs.
 */

const PING_TIMEOUT_MS = 10_000

const isModernPing = (result: OldPingResult | NewPingResult): result is NewPingResult =>
  typeof result.version === 'object'

/** Rend lisible une description de serveur, qui peut être du texte ou du JSON de chat. */
function readMotd(description: NewPingResult['description']): string {
  if (typeof description === 'string') return description
  const extra = description.extra?.map((part) => String(part?.text ?? '')).join('') ?? ''
  return `${description.text ?? ''}${extra}`.trim() || '(vide)'
}

/**
 * Deux verrous indépendants, et il faut passer les deux.
 *
 * 1. minecraft-data doit publier les données de la version (blocs, items,
 *    protocole) : sans `dataPaths.json`, `minecraftData()` renvoie `null`.
 * 2. mineflayer applique EN PLUS sa propre liste `testedVersions` dans
 *    `lib/loader.js`, plus restrictive que celle de minecraft-protocol. Une
 *    version plus récente que la dernière testée est refusée, sauf si elle
 *    partage son numéro de protocole.
 *
 * Ne vérifier que le point 1 donne un faux vert : les données de Paper 26.1.2
 * existent, mais mineflayer refuse de s'y connecter.
 */
function playableVersionFor(protocolVersion: number): string | null {
  const latest = minecraftData(latestTestedVersion)
  const oldest = minecraftData(testedVersions[0]!)

  // Les types publiés annoncent une `Version` unique là où l'exécution renvoie
  // un tableau (plusieurs correctifs partagent un même numéro de protocole).
  const index = minecraftData.postNettyVersionsByProtocolVersion.pc as unknown as Record<
    number,
    { minecraftVersion: string }[] | undefined
  >

  for (const candidate of index[protocolVersion] ?? []) {
    const data = minecraftData(candidate.minecraftVersion)
    if (!data?.blocksByName) continue

    const tooNew =
      data.version['>'](latestTestedVersion) && data.version.version !== latest?.version.version
    const tooOld = data.version['<'](oldest?.version.minecraftVersion ?? testedVersions[0]!)
    if (tooNew || tooOld) continue

    return candidate.minecraftVersion
  }
  return null
}

const target = loadServerTarget()
console.log(`Serveur   ${target.host}:${target.port}`)

let result: OldPingResult | NewPingResult
try {
  result = await ping({ ...target, closeTimeout: PING_TIMEOUT_MS })
} catch (error) {
  console.error(`\n✗ Injoignable : ${error instanceof Error ? error.message : String(error)}`)
  console.error('  Vérifier MC_HOST / MC_PORT dans .env, et que le serveur est démarré.')
  process.exit(1)
}

const version = isModernPing(result) ? result.version.name : result.version
const protocolVersion = isModernPing(result) ? result.version.protocol : result.protocol

console.log(`Version   ${version} (protocole ${protocolVersion})`)
if (isModernPing(result)) {
  console.log(`Joueurs   ${result.players.online}/${result.players.max}`)
  console.log(`MOTD      ${readMotd(result.description)}`)
} else {
  console.log(`Joueurs   ${result.playerCount}/${result.maxPlayers}`)
  console.log(`MOTD      ${result.motd}`)
}

const playable = playableVersionFor(protocolVersion)

if (playable) {
  console.log(`\n✓ Compatible. Mettre MC_VERSION=${playable} dans .env.`)
  process.exit(0)
}

console.log(`\n✗ mineflayer ne peut pas se connecter à ce serveur.`)
console.log(`  Rien de jouable pour le protocole ${protocolVersion} :`)
console.log(`  soit minecraft-data n'en publie pas les données, soit la version dépasse`)
console.log(`  la dernière testée par mineflayer (${latestTestedVersion}).`)
console.log(`  Versions jouables les plus récentes : ${testedVersions.slice(-3).reverse().join(', ')}`)
console.log('  Options détaillées dans CLAUDE.md § Versions.')
process.exit(1)
