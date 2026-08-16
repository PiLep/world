#!/usr/bin/env node
// Provisionne l'instance MineSociety sur le Crafty de l'Umbrel.
//
// Crée un serveur Paper dédié, à côté du monde déjà joué, avec les trois propriétés
// que la société exige : version parlée par mineflayer, offline-mode, et Paper pour
// BlueMap. Voir CLAUDE.md § Topologie.
//
//   node scripts/provision-crafty.mjs --dry-run   montre le plan sans rien changer
//   node scripts/provision-crafty.mjs             applique
//
// Idempotent : relancer le script reprend le serveur existant et se contente de
// remettre la configuration en état.

import { createHash, randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dryRun = process.argv.includes('--dry-run')

try {
  process.loadEnvFile(resolve(repoRoot, '.env'))
} catch {
  console.error('Aucun .env trouvé — copier .env.example vers .env.')
  process.exit(1)
}

const SERVER_NAME = 'minesociety'
const JAR_TYPE = 'paper'

const env = (key, fallback) => process.env[key]?.trim() || fallback
const required = (key) => {
  const value = env(key)
  if (!value) {
    console.error(`Variable manquante dans .env : ${key}`)
    process.exit(1)
  }
  return value
}

const craftyUrl = required('CRAFTY_URL').replace(/\/$/, '')
const craftyToken = required('CRAFTY_TOKEN')
const mcVersion = required('MC_VERSION')
const mcPort = Number(env('MC_PORT', '25566'))
const bluemapPort = Number(env('BLUEMAP_PORT', String(mcPort + 1)))

const parseNames = (value) =>
  (value ?? '')
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean)

const operators = parseNames(process.env.MC_OPS)
const whitelisted = [...new Set([...parseNames(process.env.MC_WHITELIST), ...operators])]

/** Équivalent de `UUID.nameUUIDFromBytes()` côté Java. Cf. scripts/offline-uuid.mjs. */
function offlineUuid(name) {
  const md5 = createHash('md5').update(`OfflinePlayer:${name}`, 'utf8').digest()
  md5[6] = (md5[6] & 0x0f) | 0x30
  md5[8] = (md5[8] & 0x3f) | 0x80
  const hex = md5.toString('hex')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-')
}

// Crafty présente un certificat auto-signé sur son port HTTPS.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

async function api(method, path, { json, body, headers = {} } = {}) {
  const response = await fetch(`${craftyUrl}/api/v2${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${craftyToken}`,
      ...(json ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: json ? JSON.stringify(json) : body,
  })

  const text = await response.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = { status: 'error', error: text.slice(0, 300) }
  }
  if (!response.ok || parsed.status === 'error') {
    throw new Error(`${method} ${path} → ${response.status} ${JSON.stringify(parsed).slice(0, 300)}`)
  }
  return parsed.data
}

const step = (message) => console.log(`${dryRun ? '[dry-run] ' : ''}→ ${message}`)

// ─── 1. Le serveur ─────────────────────────────────────────────────────────────

const servers = await api('GET', '/servers')
let server = servers.find((s) => s.server_name === SERVER_NAME)

if (server) {
  step(`serveur « ${SERVER_NAME} » déjà présent (${server.server_id})`)
} else {
  const inUse = servers.find((s) => s.server_port === mcPort)
  if (inUse) {
    console.error(`Le port ${mcPort} est déjà pris par « ${inUse.server_name} ». Changer MC_PORT.`)
    process.exit(1)
  }

  step(`créer « ${SERVER_NAME} » : Paper ${mcVersion}, port ${mcPort}, 2 Go`)
  if (dryRun) {
    console.log('\nLe reste du plan suppose le serveur créé ; arrêt ici en dry-run.')
    process.exit(0)
  }

  await api('POST', '/servers', {
    json: {
      name: SERVER_NAME,
      monitoring_type: 'minecraft_java',
      create_type: 'minecraft_java',
      autostart: false,
      crashdetection: false,
      minecraft_java_monitoring_data: { host: '127.0.0.1', port: mcPort },
      minecraft_java_create_data: {
        create_type: 'download_jar',
        download_jar_create_data: {
          type: JAR_TYPE,
          version: mcVersion,
          category: 'mc_java_servers',
          mem_min: 1,
          mem_max: 2,
          server_properties_port: mcPort,
          agree_to_eula: true,
        },
      },
    },
  })

  // Crafty télécharge le jar en tâche de fond ; on attend qu'il apparaisse.
  for (let i = 0; i < 30 && !server; i++) {
    await new Promise((r) => setTimeout(r, 2000))
    server = (await api('GET', '/servers')).find((s) => s.server_name === SERVER_NAME)
  }
  if (!server) {
    console.error('Serveur créé mais introuvable après 60 s. Vérifier dans l’UI Crafty.')
    process.exit(1)
  }
  step(`créé : ${server.server_id}`)
}

const serverId = server.server_id
const serverPath = server.path
const filePath = (relative) => `${serverPath}/${relative}`

const readFile = (relative) =>
  api('POST', `/servers/${serverId}/files`, { json: { path: filePath(relative) } })

const writeFile = async (relative, contents) => {
  if (dryRun) return step(`écrire ${relative} (${contents.length} o)`)
  await api('PATCH', `/servers/${serverId}/files`, {
    json: { path: filePath(relative), contents },
  })
  step(`écrit ${relative}`)
}

const makeDir = async (parent, name) => {
  if (dryRun) return step(`créer le dossier ${parent}/${name}`)
  try {
    // PUT, pas POST : `files/create` ne répond qu'à PUT et PATCH.
    await api('PUT', `/servers/${serverId}/files/create`, {
      json: { parent: parent === '.' ? serverPath : filePath(parent), name, directory: true },
    })
    step(`dossier ${name} créé`)
  } catch {
    // Déjà présent : c'est le cas nominal quand on relance le script.
  }
}

// ─── 2. server.properties ──────────────────────────────────────────────────────

const REQUIRED_PROPERTIES = {
  // Les bots n'ont pas de compte Mojang. C'est la raison d'être de cette instance.
  'online-mode': 'false',
  'enforce-secure-profile': 'false',
  // Sans authentification, la whitelist est la seule barrière.
  'white-list': 'true',
  'enforce-whitelist': 'true',
  'server-port': String(mcPort),
  motd: 'MineSociety',
  // `peaceful` pendant la mise au point : sans ça les bots passent leur temps à se
  // faire tuer, et on ne sait plus si un échec vient de l'agent ou d'un creeper.
  difficulty: env('MC_DIFFICULTY', 'peaceful'),
  gamemode: 'survival',
  // Les bots construisent près du spawn ; la protection les en empêcherait.
  'spawn-protection': '0',
  'view-distance': '10',
  'simulation-distance': '6',
}

const currentProperties = await readFile('server.properties').catch(() => '')
const lines = String(currentProperties).split('\n')
const seen = new Set()

const merged = lines.map((line) => {
  const match = /^([a-z0-9._-]+)=/.exec(line)
  const key = match?.[1]
  if (!key || !(key in REQUIRED_PROPERTIES)) return line
  seen.add(key)
  return `${key}=${REQUIRED_PROPERTIES[key]}`
})

for (const [key, value] of Object.entries(REQUIRED_PROPERTIES)) {
  if (!seen.has(key)) merged.push(`${key}=${value}`)
}

await writeFile('server.properties', merged.join('\n'))

// ─── 3. Whitelist et opérateurs ────────────────────────────────────────────────

if (whitelisted.length === 0) {
  console.error('MC_WHITELIST est vide : personne ne pourrait entrer. Abandon.')
  process.exit(1)
}

// UUID dérivés du pseudo : en offline-mode le serveur ne les demande pas à Mojang.
await writeFile(
  'whitelist.json',
  JSON.stringify(
    whitelisted.map((name) => ({ uuid: offlineUuid(name), name })),
    null,
    2,
  ),
)

await writeFile(
  'ops.json',
  JSON.stringify(
    operators.map((name) => ({
      uuid: offlineUuid(name),
      name,
      level: 4,
      bypassesPlayerLimit: false,
    })),
    null,
    2,
  ),
)

// ─── 4. Plugins ────────────────────────────────────────────────────────────────

/** Dernière version d'un plugin Modrinth tournant sur `mcVersion`. */
async function resolveModrinthJar(slug, { versionType } = {}) {
  const query =
    `https://api.modrinth.com/v2/project/${slug}/version` +
    `?loaders=${encodeURIComponent('["paper"]')}` +
    `&game_versions=${encodeURIComponent(JSON.stringify([mcVersion]))}` +
    (versionType ? `&version_type=${versionType}` : '')

  const versions = await fetch(query).then((r) => r.json())
  const latest = Array.isArray(versions) ? versions[0] : null
  const file = latest?.files?.find((f) => f.primary) ?? latest?.files?.[0]
  return file ? { file, versionNumber: latest.version_number } : null
}

async function uploadJar(file) {
  await makeDir('.', 'plugins')
  if (dryRun) return
  const bytes = new Uint8Array(await fetch(file.url).then((r) => r.arrayBuffer()))
  await api('POST', `/servers/${serverId}/files/upload`, {
    body: bytes,
    headers: {
      fileName: file.filename,
      // Chemin ABSOLU : Crafty refait un `join(server_path, location)`, donc un
      // chemin relatif sort de la base et déclenche « Traversal detected ».
      location: filePath('plugins'),
      fileSize: String(bytes.byteLength),
      // Requis même hors envoi fragmenté : Crafty calcule un dossier temporaire
      // à partir de cet identifiant et plante en 500 s'il est absent.
      fileId: randomUUID(),
      'Content-Type': 'application/octet-stream',
    },
  })
}

// ViaVersion fait entrer des clients PLUS RÉCENTS sur ce serveur. Sans lui, il faut
// un client exactement en `mcVersion` — bloquant, puisque mineflayer plafonne une
// version majeure derrière le Minecraft courant. Seuls les joueurs humains passent
// par la traduction : les bots parlent la version native du serveur, donc aucun
// risque d'identifiants de blocs traduits de travers côté agent.
const via = await resolveModrinthJar('viaversion', { versionType: 'release' })
if (!via) {
  console.warn(`\n⚠ Aucune version stable de ViaVersion ne tourne sur ${mcVersion}.`)
  console.warn(`  Il faudra un client exactement en ${mcVersion} pour rejoindre.`)
} else {
  step(`ViaVersion ${via.versionNumber} (${via.file.filename})`)
  try {
    await uploadJar(via.file)
    step('ViaVersion téléversé dans plugins/')
  } catch (error) {
    console.warn(`\n⚠ Installation de ViaVersion échouée : ${error.message}`)
    console.warn(`  Repli : déposer le jar via Crafty. ${via.file.url}\n`)
  }
}

const bluemapJar = await resolveModrinthJar('bluemap')

if (!bluemapJar) {
  console.warn(`\n⚠ Aucune version de BlueMap ne couvre Minecraft ${mcVersion}.`)
  console.warn('  Le serveur sera fonctionnel mais sans carte. Voir CLAUDE.md § Versions.')
} else {
  const jar = bluemapJar.file
  step(`BlueMap ${bluemapJar.versionNumber} (${jar.filename})`)

  // La carte est un confort : si le téléversement échoue, le serveur et les bots
  // restent utilisables. On prévient et on continue plutôt que d'échouer sec.
  try {
    await uploadJar(jar)
    step('BlueMap téléversé dans plugins/')

    // L'app Crafty de l'Umbrel ne publie qu'une plage de ports autour de 25565 :
    // le 8100 par défaut de BlueMap n'est pas joignable de l'extérieur. On déplace
    // donc son serveur web dans la plage qui passe.
    await makeDir('plugins', 'BlueMap')
    await writeFile(
      'plugins/BlueMap/webserver.conf',
      [
        '# Géré par scripts/provision-crafty.mjs',
        'enabled: true',
        'webroot: "bluemap/web"',
        'ip: "0.0.0.0"',
        `port: ${bluemapPort}`,
        '',
      ].join('\n'),
    )

    // Sans `accept-download: true`, BlueMap refuse de récupérer les textures et la
    // carte reste vide. Écrit avant le premier démarrage pour éviter un aller-retour.
    await writeFile(
      'plugins/BlueMap/core.conf',
      [
        '# Géré par scripts/provision-crafty.mjs',
        '# Vaut acceptation de l’EULA Mojang : BlueMap télécharge le client officiel',
        '# pour en extraire les textures. Cf. README § Sécurité.',
        'accept-download: true',
        'data: "bluemap"',
        'render-thread-count: -2',
        'update-cooldown: 60',
        'full-update-interval: 1440',
        'scan-for-mod-resources: true',
        'metrics: false',
        '',
      ].join('\n'),
    )
  } catch (error) {
    console.warn(`\n⚠ Installation de BlueMap échouée : ${error.message}`)
    console.warn(`  Repli : déposer ${jar.filename} dans plugins/ via le gestionnaire`)
    console.warn(`  de fichiers de Crafty. ${jar.url}`)
    console.warn('  Le serveur démarre quand même.\n')
  }
}

// ─── 5. Démarrage ──────────────────────────────────────────────────────────────

if (dryRun) {
  console.log('\n[dry-run] démarrer le serveur — rien n’a été modifié.')
  process.exit(0)
}

// `start_server` est un no-op sur un serveur déjà démarré : les plugins qu'on vient
// de déposer ne seraient jamais chargés. Il faut un vrai redémarrage.
const running = (await api('GET', `/servers/${serverId}/stats`))?.running
await api('POST', `/servers/${serverId}/action/${running ? 'restart_server' : 'start_server'}`)
step(running ? 'redémarrage demandé' : 'démarrage demandé')

console.log(`
Serveur « ${SERVER_NAME} » provisionné.

  Crafty    ${craftyUrl}/panel/server_detail?id=${serverId}
  Minecraft ${env('MC_HOST', 'umbrel.local')}:${mcPort}  (Paper ${mcVersion}, offline-mode)
  BlueMap   http://${env('MC_HOST', 'umbrel.local')}:${bluemapPort}
  Whitelist ${whitelisted.join(', ')}

Ensuite :
  pnpm mc:probe    vérifier que mineflayer parle bien à ce serveur
  pnpm dev:bot     connecter le premier bot

Si BlueMap n'est pas joignable depuis l'extérieur, son port n'est probablement pas
exposé par l'app Crafty de l'Umbrel — cf. CLAUDE.md § Topologie.`)
