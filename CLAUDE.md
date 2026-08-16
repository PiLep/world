# MineSociety

Simulation de société émergente dans Minecraft : des bots pilotés par LLM explorent,
construisent, nomment des lieux et écrivent leur propre histoire. La spécification
complète et la roadmap détaillée sont dans [`docs/vision.md`](docs/vision.md), et les
dépendances de l'écosystème dans [`docs/sources-externes.md`](docs/sources-externes.md).

**Avant d'écrire une capacité du bot, chercher si un greffon la fournit.** Le minage
écrit à la main a coûté une soirée et cassait le ramassage du butin ;
`mineflayer-collectblock` le faisait déjà correctement.

**État actuel : phase 1 terminée.** Le bot tourne sur le serveur `minesociety` de
l'Umbrel, se déplace, mine, et apparaît sur BlueMap. Pas encore de LLM, pas encore de
mémoire du monde : c'est la phase 2.

## Topologie

Deux serveurs, à ne pas confondre :

| | Serveur principal | Bac à sable |
| --- | --- | --- |
| Où | Umbrel, géré par Crafty | `docker compose` local |
| Rôle | monde joué, à terme celui des bots | développement des bots |
| Géré par | Crafty (hors de ce dépôt) | `docker-compose.yml` |
| Commandes | API Crafty (`CRAFTY_*` dans `.env`) | `pnpm sandbox:*` |

Crafty Controller 4 écoute en **HTTPS sur le port 18443** de l'Umbrel (certificat
auto-signé, donc `curl -k`). Attention, il redirige en HTTP vers une URL `https://`
sur d'autres ports du même hôte — 8081 est Nextcloud, pas Crafty.

Lecture d'un fichier du serveur via l'API (le `GET ?file=` n'existe pas) :

```bash
curl -sk -H "Authorization: Bearer $CRAFTY_TOKEN" -H 'Content-Type: application/json' \
  -X POST -d "{\"path\":\"/crafty/servers/$CRAFTY_SERVER_ID/server.properties\"}" \
  "$CRAFTY_URL/api/v2/servers/$CRAFTY_SERVER_ID/files"
```

Le bac à sable est jetable : on y casse des choses sans toucher au monde réel, et il
permet de travailler quand le serveur principal est sur une version que mineflayer ne
sait pas parler. `MC_HOST` dans `.env` décide de la cible ; tout le reste est identique.

### Prérequis du serveur principal

Pour héberger la société, un serveur doit réunir **trois** propriétés : version jouable
par mineflayer, `online-mode=false`, et Paper (BlueMap est un plugin).

Le serveur « banana » n'en a aucune — `vanilla-26.2.jar`, `online-mode=true`, monde
joué de 462 Mo sans whitelist. **On n'y touche pas.** L'instance `minesociety` a donc
été créée à côté par `pnpm crafty:provision`, opérationnelle au 16/08/2026 :

| | |
| --- | --- |
| Minecraft | `umbrel.local:25566` — Paper 1.21.11, offline-mode, whitelist |
| BlueMap | http://umbrel.local:25567 |
| Crafty | `/panel/server_detail?id=23da003b-a5b0-430b-a2ff-bacf5c50dfb8` |

### Ports : l'Umbrel ne publie qu'une plage

L'app Crafty ne publie que les ports autour de 25565 ; **8100 n'est pas joignable**
depuis le LAN. BlueMap tourne pourtant bien (« WebServer bound to all network
interfaces on port 8100 » dans les logs) — c'est le conteneur qui l'isole. D'où
`BLUEMAP_PORT=25567` : on déplace son serveur web dans la plage qui passe. Toute
nouvelle brique qui doit être joignable de l'extérieur devra faire pareil.

### Particularités de l'API fichiers de Crafty

Trois pièges, tous rencontrés, tous encodés dans `scripts/provision-crafty.mjs` :

- `files/create` répond à **PUT**, pas à POST (`METHOD_NOT_ALLOWED` sinon).
- L'en-tête `location` d'un téléversement doit être **absolu** : Crafty refait un
  `join(server_path, location)`, et un chemin relatif ressort de la base en
  « Traversal detected ».
- L'en-tête `fileId` est requis **même hors envoi fragmenté** : Crafty s'en sert pour
  nommer un dossier temporaire et lève un 500 (`join() argument must be str … not
  'NoneType'`) s'il manque.

## Organisation

```
docker-compose.yml         Bac à sable Paper + BlueMap
infra/bluemap/core.conf    Seule config BlueMap forcée (le reste est auto-généré)
infra/paper/data/          Données runtime du bac à sable — gitignoré
docs/sources-externes.md   Dépendances de l'écosystème, bogues amont, pistes à évaluer
scripts/offline-uuid.mjs   UUID hors-ligne pour whitelist/ops
scripts/provision-crafty.mjs  Provisionne l'instance MineSociety sur l'Umbrel
packages/agents/           Bots Mineflayer
```

Packages à créer au fil de la roadmap, pas avant : `packages/memory-api` (phase 3),
`packages/dashboard` (phase 4). Le workspace pnpm est déjà en `packages/*`.

Dans `packages/agents` :

- `config.ts` — lecture et validation de l'environnement, une seule fois au boot
- `actions.ts` — vocabulaire d'actions haut niveau (`goTo`, `explore`, `mine`,
  `follow`, `stop`)
  et politique de déplacement. **C'est la couche que la boucle LLM appellera en
  phase 2** : toute nouvelle capacité s'ajoute ici, pas dans le routeur de commandes.
- `commands.ts` — pilotage par le chat, banc d'essai manuel des actions
- `index.ts` — cycle de vie : connexion, reconnexion avec backoff, arrêt propre
- `probe.ts` — diagnostic de compatibilité du serveur visé
- `selftest.ts` — banc d'essai des actions, mesure de fiabilité

## Commandes

```bash
pnpm mc:probe          # le serveur visé est-il jouable ? à lancer en premier
pnpm mc:uuid           # UUID hors-ligne à déclarer côté serveur
pnpm mc:selftest       # banc d'essai des actions (il creuse : bac à sable de préférence)
                       #   SELFTEST_RUNS=2 pour raccourcir
                       #   SELFTEST_WARMUP_MS=14000 pour repositionner le bot avant
pnpm crafty:provision  # (re)met l'instance Umbrel en conformité — idempotent
                       #   --dry-run pour voir le plan sans rien changer
pnpm dev:bot           # lance le bot en watch
pnpm typecheck         # tsc --noEmit sur tout le workspace
pnpm build             # compile tout le workspace

pnpm sandbox:up        # démarre le bac à sable (première fois : ~5 min)
pnpm sandbox:logs      # suit ses logs
pnpm sandbox:console   # console admin RCON
pnpm sandbox:whitelist # écrit whitelist/ops du bac à sable et recharge à chaud
pnpm sandbox:down      # l'arrête
```

Carte BlueMap : http://umbrel.local:25567 (Umbrel) · http://localhost:8100 (bac à sable)

## Travailler en parallèle

Plusieurs bots et plusieurs mondes cohabitent, pour avancer sur des sujets distincts
sans que l'un bloque les autres.

**Plusieurs bots, un processus.** `BOT_USERNAMES=Prospector,Mason` ouvre une connexion
par pseudo, chacune avec sa reconnexion et son routeur de commandes ; la chute de l'un
n'affecte pas les autres. Tous doivent figurer dans `MC_WHITELIST`, puis
`pnpm mc:uuid` (ou `pnpm sandbox:whitelist`). Les connexions sont espacées de 5 s :
Paper rejette les connexions rapprochées d'une même adresse (`connection-throttle`).

**Plusieurs bacs à sable.** Décaler le nom de projet et les ports :

```bash
COMPOSE_PROJECT_NAME=nav SANDBOX_PORT=25575 SANDBOX_BLUEMAP_PORT=8110 \
  SANDBOX_RCON_PORT=25585 pnpm sandbox:up
```

`SANDBOX_PORT` publie le port du bac à sable ; `MC_PORT` désigne le serveur que visent
les bots. Les deux sont indépendants — viser une instance particulière se fait avec
`MC_HOST=localhost MC_PORT=25575 pnpm dev:bot`.

Un monde plat (`MC_LEVEL_TYPE=FLAT`) sert de référence de mesure, un monde normal de
cas réel : les garder sur deux instances évite de régénérer à chaque changement.

## Versions — le point qui casse en silence

Le facteur limitant est **mineflayer**, pas le serveur. Un serveur trop récent donne
un échec de connexion illisible, alors `pnpm mc:probe` avant de chercher ailleurs.

Il y a **deux verrous indépendants**, et `probe.ts` vérifie les deux :

1. `dataPaths.json` de **minecraft-data** — sans données publiées pour la version,
   `minecraftData(version)` renvoie `null`.
2. `testedVersions` de **mineflayer** (`lib/loader.js`), plus restrictive, qui refuse
   toute version postérieure à la dernière testée sauf même numéro de protocole.

La liste `supportedVersions` de node-minecraft-protocol, elle, n'est qu'indicative et
n'est pas appliquée à la connexion — s'y fier donne un faux vert. C'est l'erreur qui a
fait provisionner un serveur en 26.1.2 (données présentes, mais refusé par mineflayer)
avant de devoir le recréer en 1.21.11.

Combinaison validée, à faire évoluer d'un bloc :

| Composant | Version    | Contrainte                            |
| --------- | ---------- | ------------------------------------- |
| Minecraft | 1.21.11    | `MC_VERSION`, pilote aussi le bac à sable |
| Protocole | 774        | données présentes dans minecraft-data |
| BlueMap   | 5.16-paper | couvre 1.21.5 → 1.21.11               |

La dernière version testée par mineflayer est **1.21.11**. Ni `26.1` ni `26.2` ne
passent, malgré des données présentes pour 26.1.

## Confort de test en jeu

- `MC_DIFFICULTY=peaceful` (dans `.env`, appliqué par `crafty:provision`) : sans ça
  on ne sait pas si un échec vient de l'agent ou d'un creeper.
- Repérer un bot dans le client — contour lumineux visible à travers les murs, via la
  console Crafty. L'équipe survit aux redémarrages, l'effet est perdu à la mort :

  ```
  team add minesociety
  team modify minesociety color aqua
  team modify minesociety prefix {"text":"[bot] ","color":"aqua"}
  team join minesociety <BotName>
  effect give <BotName> minecraft:glowing infinite 0 true
  ```

## Offline-mode et UUID

Les bots n'ont pas de compte Mojang, donc `online-mode=false` est obligatoire. Deux
conséquences :

1. **Le serveur ne doit jamais être exposé sur Internet** — n'importe qui pourrait
   usurper n'importe quel pseudo. LAN / Tailscale uniquement, whitelist active.
2. **Les UUID sont dérivés du pseudo**, pas fournis par Mojang. La whitelist compare
   par UUID : tout outil qui résout les pseudos via l'API Mojang — y compris
   l'interface de Crafty — écrit les mauvais UUID et personne ne peut se connecter.
   `pnpm mc:uuid` donne les bons, à coller côté serveur.

## Banc d'essai des actions

`pnpm mc:selftest` mesure chaque action de base sur le serveur visé et affiche les
compteurs `path_update` / `path_reset`. Il creuse : à lancer sur le bac à sable ou
sur une zone sacrifiable.

Relevé au 16/08/2026, après intégration de `mineflayer-collectblock` et
`mineflayer-tool` : **3/16 au bac à sable, 4/16 au mieux sur l'Umbrel**.

Tous les échecs se ramènent à un seul défaut non résolu : **l'exécution du trajet**.
L'A* trouve ses chemins (une centaine de `success`, zéro `noPath` la plupart du
temps) mais le bot ne les parcourt pas et le pathfinder se réinitialise en boucle
(~55 `stuck` par campagne). `mine` réussit quand le bloc est adjacent et échoue dès
qu'il faut se déplacer ; seul `stop`, qui ne navigue pas, est fiable.

Ce qui a été écarté par la mesure, pour ne pas y revenir : version de Minecraft
(1.21.6 et 1.21.11 se valent, même monde), charge serveur (TPS 20, hôte à 3 %),
dégâts et knockback (gamerules désactivées), ViaVersion (retiré, sans effet),
terrain (échec identique en taïga dense et en terrain nu), chargement des chunks
(`waitForChunksToLoad`), sprint, `allow-flight`, et les corrections de position
serveur (même taux là où le bot avance correctement). La marche brute
(`setControlState('forward')`) parcourt 14,8 blocs en 6 s sans aucune correction :
le bot sait se déplacer, c'est le pilotage du pathfinder qui échoue.

## Fiabilité des actions — contrat pour la boucle LLM

Mesuré par `pnpm mc:selftest` le 16/08/2026. Un modèle doit connaître ces chiffres :
il choisira des outils fiables et découpera lui-même ce qui ne l'est pas.

| Environnement | Score | Détail |
| --- | --- | --- |
| Monde plat, difficulté `peaceful` | **9/9** | tout passe, bornes resserrées |
| Terrain accidenté vierge | 4-6/11 | très variable selon le relief |
| Flanc de montagne | 4/16 | minage 3/3, navigation en échec |

`stop` réussit partout. Sur terrain praticable, la navigation est intégralement
fiable et le minage rend son butin. `goTo` et `explore` dépendent du relief : de 3/3
à 0/3 selon l'endroit, à code identique.

**Mettre le bac à sable en `peaceful`.** Un bot tué par un monstre lâche son
inventaire : on a longtemps cru à un minage qui ne ramassait rien, alors que le butin
partait avec la mort du bot. `MC_DIFFICULTY` pilote les deux instances.

Les bornes de temps sont calées sur la pratique des essaims d'agents LLM
(cf. [`docs/sources-externes.md`](docs/sources-externes.md)) : un modèle qui replanifie
a besoin d'un refus rapide bien plus que d'une tentative acharnée.

**À retenir pour la phase 2** : les déplacements courts sont fiables, les longs ne le
sont pas. Le LLM doit viser des cibles proches et dégagées et enchaîner, plutôt que
demander un trajet lointain d'un coup.

Deux précautions de mesure, apprises à mes dépens :

- **Repartir d'un terrain vierge.** Les campagnes creusent : mesurer plusieurs fois
  au même endroit dégrade le terrain et donc le score. Depuis un secteur déjà miné on
  tombait à 1/16 là où un secteur neuf donne 6/13. Utiliser `SELFTEST_WARMUP_MS`
  pour repositionner le bot (`spreadplayers`) avant la campagne.
- **Un bot enterré fausse tout.** Le banc d'essai se désenterre au démarrage et
  affiche l'état du ciel ; sans ça on mesure un bot inerte.

## Terrain accidenté — ce que dit la communauté, et ce qu'on a mesuré

Le terrain est le facteur dominant : **13/13 en monde plat contre 4/16 en taïga**, à
code identique. Le pathfinder coupe `forward` dès qu'aucun de ses tests physiques ne
passe, puis se déclare « stuck » au bout de 3,5 s et recalcule le même chemin.

Ce qui a aidé, mesuré :

- **`@nxg-org/mineflayer-auto-jump`** — franchit les ruptures de terrain
  indépendamment du pathfinder. Le minage est passé de 0/3 à 2/3 sur les deux types
  de blocs. Réglé en `strictBlockCollision`, sans saut à chaque bord, `maxBlockOffset: 1`.
- **`mineflayer-collectblock` + `mineflayer-tool`** — trajet, outil, creusage et
  ramassage. À préférer systématiquement à du minage écrit à la main.

Ce qui a nui, mesuré :

- **`allow1by1towers: true`**, pourtant présenté par la doc comme utile pour gravir
  les reliefs : le bot pose et casse des blocs sans arrêt, 111 `block_updated` en une
  campagne, score tombé de 5/16 à 1/16. Laissé à `false`.
- **Donner des outils au bot** ne change rien à la navigation (hypothèse du creusage
  trop lent face au seuil de 3,5 s : écartée).

Pièges connus recensés en amont, à garder en tête :
[#227](https://github.com/PrismarineJS/mineflayer-pathfinder/issues/227) (blocage sur
trou de 2 blocs si `allowSprinting` est faux mais `allowParkour` vrai — nos deux sont
vrais), [#310](https://github.com/PrismarineJS/mineflayer-pathfinder/issues/310)
(chemins diagonaux jugés praticables alors qu'ils sont bloqués),
[#273](https://github.com/PrismarineJS/mineflayer-pathfinder/issues/273) (chemin
partiel laissant un objectif actif sans issue),
[#222](https://github.com/PrismarineJS/mineflayer-pathfinder/issues/222) (attente
infinie face à un bloc incassable).

**Conséquence pour la phase 2** : viser des cibles proches et dégagées, en enchaînant
des bonds courts. `goTo` court passe, `goTo` moyen et `explore` restent à 0/3 sur
terrain accidenté.

### Les déplacements rendent un compte rendu

`goTo`, `explore` et `goToPlayer` retournent un `TravelResult`
(`arrived`, `travelled`, `remaining`, `stoppedBy`) au lieu d'échouer en tout-ou-rien.
Un terrain infranchissable n'est plus une exception opaque : l'appelant sait jusqu'où
le bot est allé et ce qui l'a stoppé, donc il peut réessayer autrement, viser plus
près, ou creuser. C'est la forme qu'attend un outil LLM.

Ces méthodes ne lèvent plus que sur interruption (une consigne en remplace une autre)
ou erreur d'appel (joueur invisible, coordonnées invalides).

### Percement en dernier recours

Quand ni le trajet direct ni les contournements ne passent, `travel` fait creuser le
bot droit vers la cible, en escalier s'il faut monter. C'est lent, ça marque le
paysage, mais ça rend le déplacement **indépendant du relief** : là où le pathfinder
renonce, un tunnel passe.

Le percement est volontairement primitif — aucune recherche de chemin, juste une
ligne droite — parce que c'est précisément quand la recherche de chemin échoue qu'on
y recourt. Il refuse de percer vers l'eau ou la lave, qui noieraient la galerie.

Première version à plat : le bot arrivait **21 blocs sur 24** puis restait bloqué dix
mètres sous un sommet. D'où l'escalier.

Le percement rapproche nettement — de 0-5 blocs parcourus à 10-21 sur les trajets qui
échouaient — mais **il ne suffit pas** sur les reliefs les plus hostiles, et il allonge
les échecs. Son budget est donc serré : mieux vaut un refus rapide et renseigné qu'une
longue tentative vaine.

**Effet de bord à connaître** : après un percement le bot se trouve dans une galerie,
et les actions suivantes partent de là. Le banc d'essai se désenterre au démarrage,
mais un enchaînement d'actions peut laisser le bot sous terre.

### Contournement latéral

Après un blocage, le pathfinder recalcule **le même chemin** : rien n'a changé dans le
monde, l'A* rend la même réponse, le bot se coince à l'identique. `approachInHops`
décale donc le point de passage suivant perpendiculairement à la marche
(`DETOUR_OFFSETS`), ce qui pose un problème réellement différent à l'A*.

Mesuré sur un même site : blocages **80 → 20**, `goTo` moyen **0/2 → 2/2**.

### Échecs bornés

Un outil qui met cent secondes à répondre « je n'y arrive pas » est inexploitable par
un modèle. `TRAVEL_BUDGET_MS` borne le trajet entier, bonds compris, en plus du délai
par bond — les échecs sont passés de 80-100 s à une soixantaine.

**Attention aux comparaisons** : `spreadplayers` ne redonne jamais le même relief, même
aux mêmes coordonnées. Deux campagnes « au même endroit » ne sont pas comparables ;
seul le monde plat offre une référence stable.

## Leçons de la doc mineflayer

- `bot.dig()` se résout **aussi bien quand le bloc casse que lorsqu'elle est
  interrompue** (c'est écrit dans la doc). S'y fier pour compter les blocs minés
  surestime le résultat : seul l'état du monde après coup fait foi.
- Casser un bloc ne le met pas en poche. Minecraft ne ramasse tout seul que dans un
  rayon d'environ un bloc, or on creuse jusqu'à 3 blocs : il faut aller chercher les
  entités `name === 'item'`. Mesuré avant correction : 3 bûches cassées, 0 en poche.
- `bot.pathfinder.searchRadius` vaut **-1 (non borné)** par défaut. Sur un monde aux
  centaines de chunks chargés, l'A* n'aboutit plus : 568 `path_update: partial` pour
  10 `success` sur un trajet de 18 blocs, contre 19 succès et zéro partiel à 64.
- En cas de doute sur un déplacement, écouter `path_update` (`success` / `partial` /
  `timeout` / `noPath`) et `path_reset` (dont `stuck`, `chunk_loaded`). C'est la
  surface de diagnostic documentée, et elle donne la réponse en une mesure.
- `bot.waitForChunksToLoad()` avant toute recherche de bloc ou de chemin : `spawn`
  ne garantit pas que le monde soit chargé.

## Pièges connus de mineflayer-pathfinder 2.4.5

Documentés parce qu'ils coûtent une soirée chacun, et que les types publiés mentent :

- `pathfinder.stop()` n'arrête rien : il arme un drapeau consommé au prochain
  `resetPath()`. Appelé **après** `setGoal(null)`, il fait échouer le `goto()`
  *suivant*. D'où l'ordre dans `BotActions.stop()`.
- `GoalBreakBlock` est cassé : son `isEnd()` appelle sans argument et lève dans le
  tick physique, ce qui tue le process. Son `index.d.ts` annonce en plus un
  constructeur qui n'est pas celui de l'implémentation. Ne pas l'utiliser.
- `GoalLookAtBlock` teste la visibilité avec `world.raycast()`, qui est asynchrone,
  mais en lit le résultat comme s'il était synchrone : le goal n'est jamais atteint.
- Le pathfinder ne se déclare jamais en échec quand le bot s'englue (typiquement
  dans l'eau). D'où la borne de temps dans `BotActions.navigate()` : **toute action
  doit se terminer**, sans quoi la boucle LLM se bloque.
- Interop CJS→ESM : `goals` (pathfinder) et `ping` (minecraft-protocol) ne sont pas
  repérés comme exports nommés. `import { goals }` compile et explose au runtime —
  passer par l'export par défaut.

## Conventions

- **Langue** : identifiants en anglais ; commentaires, docs et commits en français
- **Stack** : TypeScript partout, Node 22+, ESM, monorepo pnpm
- **Pas de sur-ingénierie en phase 1-3** : POC d'abord, refacto ensuite. Pas de couche
  d'abstraction avant d'avoir deux cas d'usage réels.
- **Tests** : sur la logique métier de la mémoire du monde uniquement. Ne pas tester
  Mineflayer ni le réseau.
- **LLM** : à partir de la phase 2, toute interaction LLM passe par un module
  `llm-router` unique — jamais d'appel direct à une API depuis un bot. Il porte le
  choix local/API et le logging tokens/coûts.
- **Secrets** : jamais en dur, jamais commités. Tout passe par `.env` (gitignoré),
  documenté dans `.env.example`.
- **Itération** : chaque phase tourne de bout en bout avant de passer à la suivante.

## Critères de done par phase

1. **Fondations** — bot visible sur BlueMap, pilotable par commandes chat ✅
2. **Bot intelligent** — un objectif en langage naturel exécuté sans intervention
3. **Mémoire du monde** — un bot nomme une zone, un autre y fait référence plus tard
4. **Société** — une ville fondée et construite collectivement, visible au dashboard
5. **Monde vivant** — chronique narrative, régions, factions
