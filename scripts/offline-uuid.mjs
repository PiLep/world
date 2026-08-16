#!/usr/bin/env node
// Calcule les UUID *hors-ligne* des joueurs et bots déclarés dans .env.
//
// En offline-mode, le serveur n'interroge pas Mojang : il dérive l'UUID du pseudo
// (UUID v3 sur "OfflinePlayer:<pseudo>"), et la whitelist est comparée par UUID.
// Tout outil qui résout les pseudos via l'API Mojang — y compris l'interface d'un
// panel comme Crafty — écrit donc des UUID en ligne, jamais reconnus, et
// inexistants pour des bots qui n'ont pas de compte.
//
//   node scripts/offline-uuid.mjs                  affiche la table et le JSON
//   node scripts/offline-uuid.mjs --write-sandbox  écrit aussi les fichiers du bac à sable

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sandboxDataDir = resolve(repoRoot, 'infra/paper/data')
const writeSandbox = process.argv.includes('--write-sandbox')

try {
  process.loadEnvFile(resolve(repoRoot, '.env'))
} catch {
  console.error('Aucun .env trouvé — copier .env.example vers .env.')
  process.exit(1)
}

/** Équivalent de `UUID.nameUUIDFromBytes()` côté Java, utilisé par le serveur. */
function offlineUuid(name) {
  const md5 = createHash('md5').update(`OfflinePlayer:${name}`, 'utf8').digest()
  md5[6] = (md5[6] & 0x0f) | 0x30 // version 3
  md5[8] = (md5[8] & 0x3f) | 0x80 // variante IETF
  const hex = md5.toString('hex')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-')
}

const parseNames = (value) =>
  (value ?? '')
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean)

const operators = parseNames(process.env.MC_OPS)
// Les opérateurs doivent aussi pouvoir entrer.
const whitelisted = [...new Set([...parseNames(process.env.MC_WHITELIST), ...operators])]

if (whitelisted.length === 0) {
  console.error('MC_WHITELIST est vide : personne ne pourrait se connecter. Abandon.')
  process.exit(1)
}

const whitelistEntries = whitelisted.map((name) => ({ uuid: offlineUuid(name), name }))
const opsEntries = operators.map((name) => ({
  uuid: offlineUuid(name),
  name,
  level: 4,
  bypassesPlayerLimit: false,
}))

const width = Math.max(...whitelisted.map((n) => n.length))
console.log('UUID hors-ligne\n')
for (const { name, uuid } of whitelistEntries) {
  console.log(`  ${name.padEnd(width)}  ${uuid}${operators.includes(name) ? '  (op)' : ''}`)
}

console.log('\nwhitelist.json')
console.log(JSON.stringify(whitelistEntries, null, 2))
if (opsEntries.length > 0) {
  console.log('\nops.json')
  console.log(JSON.stringify(opsEntries, null, 2))
}

if (!writeSandbox) {
  console.log(
    '\nServeur géré par un panel (Crafty…) : coller ce JSON dans whitelist.json / ops.json,',
  )
  console.log('puis `whitelist reload` depuis la console du serveur.')
  process.exit(0)
}

mkdirSync(sandboxDataDir, { recursive: true })
writeFileSync(resolve(sandboxDataDir, 'whitelist.json'), JSON.stringify(whitelistEntries, null, 2) + '\n')
writeFileSync(resolve(sandboxDataDir, 'ops.json'), JSON.stringify(opsEntries, null, 2) + '\n')
console.log(`\nÉcrit dans ${sandboxDataDir}`)

// Rechargement à chaud si le bac à sable tourne ; sinon lu au prochain démarrage.
const reload = spawnSync(
  'docker',
  ['compose', 'exec', '-T', 'mc', 'rcon-cli', 'whitelist', 'reload'],
  { cwd: repoRoot, encoding: 'utf8' },
)

console.log(
  reload.status === 0
    ? 'Whitelist rechargée sur le bac à sable en cours.'
    : 'Bac à sable non joignable — prise en compte au prochain démarrage.',
)
