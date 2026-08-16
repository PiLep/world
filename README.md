# MineSociety

Une société qui s'écrit toute seule : des bots Minecraft pilotés par LLM explorent,
construisent, nomment les lieux qu'ils découvrent et laissent une trace de leur
histoire. On observe le monde depuis une carte web, ou on va s'y promener.

📖 [Vision et roadmap](docs/vision.md) · 🛠️ [Conventions](CLAUDE.md) · 🧩 [Sources externes](docs/sources-externes.md)

**État : phase 1 terminée.** Les bots tournent sur le serveur `minesociety` de
l'Umbrel, se déplacent, minent et apparaissent sur BlueMap. Leur fiabilité est
mesurée par `pnpm mc:selftest` et [consignée](CLAUDE.md) : parfaite sur terrain
plat, inégale sur terrain accidenté. Le LLM arrive en phase 2.

## Prérequis

Node 22+, pnpm 10+, Docker. Pas besoin de Java : le bac à sable tourne en conteneur.

## Démarrage

```bash
cp .env.example .env      # renseigner MC_HOST, MC_WHITELIST, MC_OPS, RCON_PASSWORD
pnpm install
pnpm mc:probe             # le serveur visé est-il jouable par mineflayer ?
```

`mc:probe` est le premier réflexe : il dit si mineflayer sait parler à ce serveur, et
quelle valeur mettre dans `MC_VERSION`. Un serveur incompatible se manifeste sinon par
une déconnexion sans explication.

### Contre le serveur de l'Umbrel

Il faut d'abord qu'il remplisse [trois conditions](CLAUDE.md#prérequis-du-serveur-principal) :
version supportée, `online-mode=false`, et Paper pour BlueMap. Ensuite :

```bash
pnpm mc:uuid              # UUID hors-ligne à déclarer dans la whitelist du serveur
pnpm dev:bot
```

### Plusieurs bots, plusieurs mondes

`BOT_USERNAMES=Prospector,Mason` fait tourner plusieurs bots dans un seul processus.
Pour des mondes séparés — un chantier par instance — décaler projet et ports :

```bash
COMPOSE_PROJECT_NAME=nav SANDBOX_PORT=25575 SANDBOX_BLUEMAP_PORT=8110 \
  SANDBOX_RCON_PORT=25585 pnpm sandbox:up
MC_HOST=localhost MC_PORT=25575 pnpm dev:bot
```

Détails dans [CLAUDE.md § Travailler en parallèle](CLAUDE.md#travailler-en-parallèle).

### Contre le bac à sable local

```bash
pnpm sandbox:whitelist
pnpm sandbox:up           # premier démarrage : ~5 min
                          # MC_LEVEL_TYPE=FLAT pour un monde plat, utile aux mesures
pnpm sandbox:logs         # attendre "Done (…)! For help, type help"
MC_HOST=localhost pnpm dev:bot
```

Le premier démarrage télécharge Paper puis BlueMap, et génère le monde. BlueMap
récupère ensuite le client Minecraft officiel pour en extraire les textures, et le
premier rendu est progressif — c'est normal que la carte soit vide au début.

- **Carte** → http://localhost:8100, le bot apparaît comme un joueur
- **En jeu** → se connecter à `localhost:25565` avec le pseudo mis dans `MC_OPS`,
  depuis un client à la version de `MC_VERSION`

## Piloter le bot

Dans le chat en jeu, préfixe `!` par défaut :

| Commande            | Effet                               |
| ------------------- | ----------------------------------- |
| `!help`             | liste les commandes                 |
| `!pos`              | position du bot                     |
| `!come`             | le bot vient vers toi               |
| `!goto <x> <y> <z>` | déplacement vers des coordonnées    |
| `!explore <x> <z>`  | va vers un point, quel que soit le relief |
| `!follow [pseudo]`  | te suit (ou suit quelqu'un)         |
| `!mine <bloc> [n]`  | mine n blocs, ex. `!mine oak_log 3` |
| `!stop`             | tout arrêter                        |

Une nouvelle commande interrompt celle en cours. Un déplacement qui s'éternise est
abandonné au bout d'une minute plutôt que de bloquer le bot en silence.

## Arrêt

```bash
pnpm sandbox:down    # le monde est conservé dans infra/paper/data/
```

Le bot s'arrête proprement avec `Ctrl-C` (il se déconnecte avant de sortir) et se
reconnecte tout seul, avec backoff, si le serveur redémarre.

## Sécurité

Les bots n'ayant pas de compte Mojang, leur serveur tourne forcément en
`online-mode=false` — donc **aucun pseudo n'y est authentifié**.

- Ne jamais exposer un tel serveur sur Internet. LAN ou Tailscale uniquement.
- Garder la whitelist active, avec les UUID hors-ligne donnés par `pnpm mc:uuid`.
- RCON du bac à sable n'écoute que sur `127.0.0.1`.
- Les secrets vivent dans `.env`, qui est gitignoré.

En activant BlueMap (`accept-download: true` dans `infra/bluemap/core.conf`), on
accepte que le plugin télécharge le client Minecraft officiel chez Mojang pour en
extraire les textures — au même titre que `EULA=TRUE`.
