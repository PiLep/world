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

### ⚠️ `CRAFTY_SERVER_ID` désigne quel serveur ?

**À vérifier avant toute commande Crafty.** Le `.env` a longtemps porté l'identifiant
de **banana** (`00fa2e5d-…`), pas celui de MineSociety (`23da003b-…`) — reliquat
d'avant la création de l'instance. Or `pnpm crafty:provision` réécrit
`server.properties` et redémarre le serveur qu'on lui désigne : lancé tel quel, il
reconfigurait le monde joué de 462 Mo qu'on s'interdit de toucher. Rien n'est arrivé
uniquement parce que banana était éteint.

Le contrôle, à faire avant d'agir :

```bash
curl -sk -H "Authorization: Bearer $CRAFTY_TOKEN" "$CRAFTY_URL/api/v2/servers" \
  | jq -r '.data[] | "\(.server_id)  \(.server_name)  port=\(.server_port)"'
```

### Console : l'endpoint `stdin` veut du texte brut

`POST /api/v2/servers/{id}/stdin` attend la commande **en corps de requête texte**,
pas en JSON. Envoyer `{"command":"list"}` renvoie `{"status":"ok"}` — et écrit
littéralement `{"command":"list"}` dans la console, où le serveur répond « Unknown or
incomplete command ». Le `ok` ne dit que « transmis », jamais « exécuté » : **la seule
vérification qui vaut est le journal du serveur.**

```bash
curl -sk -X POST -H "Authorization: Bearer $CRAFTY_TOKEN" \
  -H 'Content-Type: text/plain' --data-binary 'list' \
  "$CRAFTY_URL/api/v2/servers/$CRAFTY_SERVER_ID/stdin"
```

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
packages/llm-router/       Passage unique vers les modèles de langage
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
pnpm mc:mineprobe      # pourquoi le bot n'arrive-t-il pas à miner tel bloc ?
                       #   pnpm mc:mineprobe spruce_log 20
pnpm llm:probe         # les modèles répondent-ils, et en combien de temps ?
                       #   LLM_PROBE_RUNS=5 pour affiner la médiane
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

## La boucle de décision — `packages/agents/src/brain.ts`

Observer, choisir un outil, l'exécuter, consigner, recommencer. Toute l'intelligence
est dans le modèle ; tout ce qui doit être fiable est dans `BotActions`.

Démarrage : renseigner `BOT_GOAL` dans `.env` et lancer `pnpm dev:bot`. Vide, les
bots se connectent et attendent les commandes du chat — comportement de la phase 1,
utile pour observer sans dépenser d'appels. `!stop` reprend la main à tout moment.

Outils exposés au modèle : `mine`, `craft`, `clearArea`, `buildHouse`, `place`,
`goTo`, `explore`, `done`. La raison de chaque geste est **dite dans le chat** :
c'est ce qui rend une session lisible depuis le jeu.

`place(block, x, y, z)` est le seul outil de pose unitaire, et c'est par lui que
passent la porte, le coffre, l'établi et les torches. Sans lui, le modèle savait
monter des murs mais rien y installer.

Les bornes de tour sont **par outil** (`TURN_BUDGET_MS`) : 200 s pour une maison
entière, 20 s pour une fabrication. Une borne unique coupait forcément la
construction au milieu — même raisonnement que les bornes par voie du routeur.

Les dimensions hors plage sont **serrées, pas refusées** : le modèle a perdu un tour
entier sur « la taille doit être un entier entre 3 et 9 », pour une intention
parfaitement claire.

### `bot.on('error')` ne suffit pas à garder le processus en vie

Documenté ici parce que le contraire l'était : le gestionnaire d'agents installe un
`bot.on('error')` pour qu'une chute n'emporte pas les autres bots. **Ça ne couvre
pas tout.** Le minuteur de keepalive de minecraft-protocol lève depuis une promesse
que personne n'attend ; Node ne voit pas un événement `error` mais un rejet non
capturé, et tue le processus.

Mesuré en session : « client timed out after 30000 milliseconds » a emporté le bot
**et sa reconnexion**, pour une coupure passagère — précisément le cas que le
gestionnaire existe pour absorber. D'où les garde-fous `unhandledRejection` et
`uncaughtException` dans `index.ts` : on journalise, on ne meurt pas, l'événement
`end` déclenche la reconnexion normale.

**Effet de bord non résolu** : à la reconnexion, un nouveau `Brain` est construit,
donc le journal et le chantier en cours sont perdus. La mission redémarre de zéro.
Il faudra les faire survivre à une reconnexion quand les sessions s'allongeront.

### Donner de la connaissance, pas des interdits

Première version : une liste de blocs interdits en dur, pour empêcher les murs en
terre. Mauvaise réponse — ça masque le problème au lieu de le résoudre, et ça ne
s'étend à rien. Le prompt système porte donc une section **« ce que tu sais du jeu »** :
recettes et ratios (1 bûche → 4 planches), le fait qu'une pioche est requise pour que
la pierre rende quoi que ce soit, et le rôle réel de la terre — matériau de dépannage,
pas de mur. Le bot peut toujours poser de la terre ; il sait maintenant ce que ça vaut.

Ce que ça a réparé rétroactivement : le bot minait de la pierre à mains nues pendant
des tours entiers. Les blocs cassaient, rien ne tombait. Ce n'était pas un défaut de
navigation, c'était de l'ignorance des règles du jeu.

### `craft` compte des objets, pas des opérations

`bot.craft(recipe, n)` exécute *n fois* la recette. Un joueur — et un modèle — pense
« 24 planches », pas « 6 opérations ». `BotActions.craft()` convertit donc :
`craft(oak_planks, 24)` consomme 6 bûches et rend 24 planches. Sans cette conversion,
le modèle demandait 8 planches et en obtenait 8 fois trop, ou pas assez.

C'est le levier de vitesse le plus fort de tous : **×4 sur le matériau** pour un seul
tour de fabrication, là où abattre quatre arbres prend quatre tours.

Trois mécanismes, tous repris des essaims mineflayer existants :

- **Les échecs sont réinjectés** dans l'observation du tour suivant. Vérifié en jeu :
  le bot a tenté de bâtir avec un inventaire vide, a lu `plus de oak_log en poche`, et
  a basculé sur le minage tout seul au tour d'après.
- **Deux échecs identiques retirent l'outil fautif** pour un tour, et font passer la
  décision de la voie `decide` à la voie `plan` — on ne paie la réflexion que quand
  le réflexe a échoué deux fois.
- **Tout est borné** : 40 tours, 20 minutes de mission, et surtout **75 s par tour**.

### Le piège des bornes qui se cumulent

Les primitives ont chacune leur borne, mais elles s'additionnent : `mine` s'accorde
15 s par bloc, donc `mine(stone, 16)` immobilise la mission quatre minutes. Mesuré au
premier essai sur l'Umbrel — **191 s sans le moindre signe de vie**, alors que la
boucle est censée rendre la main toutes les quelques secondes.

D'où la borne par tour, et le plafond de 4 blocs minés par tour : `4 × 15 s = 60 s`
reste sous les 75 s, si bien que c'est la borne de `mine` qui parle en premier, avec
son motif utile, plutôt que le couperet générique du tour.

**Règle générale** : quand une borne en enveloppe une autre, vérifier que l'intérieure
expire la première. Sinon le message d'échec est toujours le moins informatif des deux.

### `mine` visait des troncs en pleine hauteur — `pnpm mc:mineprobe`

Cinq campagnes de suite, le bot n'a jamais réussi à abattre un `spruce_log`. Trois
hypothèses successives — distance, budget, filtres — toutes fausses. La sonde
`pnpm mc:mineprobe <bloc> [rayon]` a tranché en un lancement :

```
   distance   Δy   position
        5.0    3   27 73 12
        5.7    4   27 74 12
        6.5    5   27 75 12
        7.1    0   22 70 7     ← premier tronc atteignable
```

`findBlocks` trie en **distance 3D**, donc un tronc à cinq blocs de haut passe avant
un tronc au sol à sept blocs. `mine` prenait les trois plus proches : les trois
étaient en pleine hauteur, sans aucune position au sol d'où les atteindre. Le bot ne
sait pas grimper — il ne renonce pas pour autant, il tourne autour de l'arbre jusqu'à
expiration du budget. Les cibles sont désormais filtrées sur `MINE_REACH_UP` /
`MINE_REACH_DOWN` (±2 blocs).

**Deux leçons de méthode**, plus utiles que le correctif :

- Après trois hypothèses fausses, écrire la sonde coûte moins cher qu'une quatrième
  intuition. Elle reste ensuite dans le dépôt.
- La première version de cette sonde concluait sur la **distribution** (« 20 cibles
  sur 40 sont en hauteur, donc la plupart sont accessibles ») et disait le contraire
  de la vérité. Ce qui compte n'est pas la moyenne mais **ce que l'outil sélectionne**
  : 3 sur 3. Mesurer la tête, pas la moyenne.

### Le rayon de recherche, coût caché d'un minage

`mine` cherchait ses cibles à **64 blocs**. Mesuré : le bot repérait un arbre à
quarante blocs et partait à pied, si bien que le tour entier passait en trajet — le
point faible connu — sans qu'un seul bloc soit miné. Le symptôme (« trop long ») ne
désignait ni le minage ni le budget, mais la distance.

Le rayon est donc **borné à 20 blocs pour la boucle** (`MINE_RADIUS`), le défaut large
restant pour les commandes manuelles. Soit il y a de quoi travailler sur place, soit
le refus arrive en une seconde et le modèle décide d'un déplacement — action bornée et
renseignée, au lieu d'un trek caché dans un minage.

**Le motif général de la session** : trois fois de suite, un symptôme lisible
(« trop long ») a désigné la mauvaise cause. Une borne dit *qu'*une action a échoué,
jamais *pourquoi*. Chaque fois, la réponse était de rendre le compte rendu plus
précis, pas de desserrer la borne.

### `buildHouse` : chiffrer avant de poser, et restreindre le vocabulaire

Le défaut qui produisait le plus de dégâts n'était aucun bug : c'était de laisser le
modèle bâtir **par morceaux**. Il posait quinze blocs, tombait en panne de matériau,
partait en chercher, dérivait vers un autre site, et rien n'aboutissait — trois
demi-structures à trois endroits pour une soirée. Deux décisions ont répondu à ça :

- **`buildOutline` et `buildSlab` sont retirés du vocabulaire du modèle.** Ils
  survivent comme rouages internes. Il ne dispose que de `buildHouse`, tout ou rien.
- **`buildHouse` chiffre le reste à faire et refuse de poser un seul bloc** si
  l'inventaire ne couvre pas. Il rend le manque exact : « il reste 11 × cobblestone
  à poser (12 déjà debout sur 23), je n'en ai que 3 ». Un refus chiffré vaut mieux
  qu'un demi-mur.

Pas de plancher : le sol en tient lieu. Une dalle au niveau du terrain se heurtait
au sol existant, que `clearArea` refuse de creuser — à raison, pour que le bot ne
tombe pas dans son chantier. Supprimer le plancher supprime la contradiction.

La toiture se pose **des bords vers le centre** : en partant du milieu, la première
tuile n'a rien contre quoi s'appuyer.

#### Trois bugs à connaître, tous nés d'une précaution raisonnable

**Déblayer défaisait.** `buildHouse` déblaie le volume avant de bâtir — nécessaire
face au relief — mais ce volume contient les murs. Chaque appel démolissait donc les
blocs du passage précédent. Symptôme : **11 murs, 0 toit, trois appels de suite, à
l'identique.** Un plateau parfaitement stable est un signal, pas une coïncidence.
`clearArea` accepte désormais un matériau à épargner.

**Le devis ignorait l'existant.** Il chiffrait la maison entière à chaque relance :
23 blocs réclamés quand 12 étaient debout et qu'il n'en manquait qu'une dizaine. Le
chantier se bloquait sur un chiffre faux. C'est le pendant du bug précédent — deux
façons d'ignorer le travail déjà fait, l'une en le détruisant, l'autre en refusant
de le compter.

**Une correction périphérique ne survit pas à une extraction.** Le niveau d'approche
avait été corrigé dans `buildSlab` (seul le centre *horizontal* compte ; viser la
hauteur de l'ouvrage envoie le bot dans le sol). En extrayant `buildCells` comme
noyau commun, l'ancien comportement est revenu par le chemin partagé. Le correctif
vit maintenant dans `buildCells`, à l'endroit unique où passent murs, dalles et toit.

#### Le plafond qui reste : l'approvisionnement

Aucun correctif de la soirée ne l'a touché, et c'est lui qui décide. Le bot récolte
**2 blocs par cycle de deux tours** ; une maison de 3 côtés coûte 23 blocs, une de 5
en coûte 55. À ce rythme, un bâtiment complet est hors de portée d'une mission de
40 tours. Les pistes, par ordre d'effet :

1. **Abattre un arbre entier** — demande de savoir grimper, chantier en soi. C'est le
   correctif de fond.
2. **Suivre l'avancement dans le harnais** (murs 3/14, toit 9/9), comme le devis.
3. **Filtrer les fabrications hors sujet** — mesuré, le bot a fabriqué 18 bâtons et
   un bouton en bois, consommant les planches qui lui ont manqué ensuite.

À savoir pour les mesures : **les cycles de test consomment le stock du monde.** La
pierre du bot est passée de 79 à 17 au fil d'une quinzaine de relances, ce qui a
faussé les derniers essais. Repartir d'un inventaire connu avant de conclure.

### Une enceinte se centre une fois pour toutes

`buildOutline` sans coordonnées se centre **là où le bot se tient**. Quand le modèle
lit « des blocs sont hors de portée », se décale et relance, le centre se décale avec
lui : il commence une deuxième cabane à côté de la première. Observé en jeu — 4 blocs
hors de portée au premier passage, 12 au suivant, le compte montant au lieu de
descendre. Le compte rendu rappelle donc le centre employé, à repasser tel quel.

### Dire au modèle ce qu'il a, pas seulement ce qui manque

Mesuré : le bot a miné 6 `acacia_log` puis a voulu bâtir en `spruce_log`. L'échec
disait « plus de spruce_log », et il est reparti chercher du spruce — deux tours
perdus. Les messages d'échec de matériau listent donc maintenant **l'inventaire réel**.
Un refus qui ne dit que ce qui manque invite à redemander autre chose d'absent.

## Routage des modèles — `packages/llm-router`

Passage obligé vers les modèles : **aucun bot n'appelle une API directement**. Un
seul endroit pour changer de fournisseur, mesurer les coûts et borner les échecs.

L'appelant décrit son besoin, jamais le fournisseur. Quatre voies câblées dans
`ROUTES` (`config.ts`), qui sont surtout **quatre horloges** — c'est la fréquence
d'appel qui détermine tout le reste :

| Tâche | Modèle | Réflexion | Rythme | Pour quoi |
| --- | --- | --- | --- | --- |
| `decide` | `deepseek-v4-flash` | **coupée** | ~1 s, dans la boucle | que fait le bot maintenant |
| `plan` | `deepseek-v4-flash` | effort `high` | à la demande | sortir d'un blocage, découper un objectif |
| `strategize` | `deepseek-v4-flash` | effort `max` | **hors boucle** | où fonder, quoi bâtir, dans quel ordre |
| `narrate` | `claude-opus-5` | adaptative | rare | nommer un lieu, écrire la chronique |

La règle qui tombe de la mesure : **la réflexion appartient aux tâches de fond**.
Elle ne coûte presque rien en argent, beaucoup en latence, et énormément en
imprévisibilité — ce qui la rend inutilisable dans la boucle et parfaitement adaptée
hors d'elle.

Cette répartition **inverse celle de la spec** (local pour le routinier, Claude pour
le complexe). DeepSeek Flash coûte ~50× moins cher que Claude en sortie, ce qui lui
prend le seul argument du modèle local ; et 16 Go de VRAM ne suffisent pas là où le
projet de référence en demande 32 pour 5 bots. Le local reste une option de repli
hors-ligne, pas un pilier.

### Latence mesurée — et pourquoi les bornes sont par voie

`pnpm llm:probe` au 16/08/2026, depuis la France vers `api.deepseek.com` :

| Voie | Médiane | Étendue | Sortie | Coût/appel | Borne |
| --- | --- | --- | --- | --- | --- |
| `decide` sans réflexion | **1,2 s** | 1,0 – 1,4 s | 26 – 58 tok | $0,000028 | 15 s |
| `decide` effort `low` | 8,9 s | 3,8 – 16,9 s | 340 – 1756 tok | $0,00030 | — |
| `plan` effort `high` | 7,8 s | 3,4 – 37,1 s | 253 – 3765 tok | $0,00030 | 90 s |
| `strategize` effort `max` | 82 s | 34,6 – 161,2 s | 2958 – 12766 tok | $0,0027 | 300 s |

Trois choses à en retenir :

**La réflexion coûte en latence, pas en argent.** Sur `decide` elle multipliait la
latence par sept et la variance par vingt, pour un choix contraint entre cinq actions
où elle n'apportait rien. Coupée par défaut ; `LLM_DECIDE_THINKING=on` la rallume si
une mesure dit le contraire.

**C'est la variance qui tue une boucle, pas la moyenne.** `plan` a une médiane
honnête de 7,8 s mais grimpe à 37 s sans prévenir. Un appelant doit le traiter comme
asynchrone : le bot fait quelque chose de sûr pendant ce temps, il n'attend pas.

**Les bornes sont par voie, dans `ROUTES`.** Une borne globale est forcément fausse
pour quelqu'un — les 60 s qui servaient partout au départ tuaient `strategize` à tous
les coups. `LLM_TIMEOUT_MS` et `LLM_BUDGET_MS` restent disponibles pour forcer toutes
les voies, mais c'est un outil d'expérimentation, pas un réglage de production.

Projection : 5 bots, une décision toutes les 10 s → **~0,05 $/h**, un demi-dollar
pour une nuit de dix heures. Une tâche stratégique toutes les cinq minutes ajoute
0,03 $/h. Le budget n'est pas le sujet.

Deux pièges vus à la mesure, tous deux corrigés dans le code :

- **Le plafond de tokens inclut la réflexion.** À 1 024 tokens, `decide` échouait une
  fois sur deux : la réflexion mangeait le budget et le json sortait tronqué. Ça
  remontait en « JSON.parse a échoué », ce qui envoie chercher du mauvais côté — d'où
  le test explicite de `finish_reason === 'length'`, qui nomme le vrai problème.
- **Les tentatives ratées sont facturées.** Le routeur cumule donc la consommation de
  toutes les tentatives dans le coût rendu, pas seulement celle qui a réussi.

- `complete()` — texte libre.
- `completeJson()` — sortie structurée **validée**. Claude applique le JSON Schema
  nativement ; DeepSeek ne sait pas le faire et le reçoit décrit dans son prompt. La
  fonction `parse` fournie par l'appelant est donc la seule garantie réelle : lever
  dedans renvoie l'erreur au modèle et redemande.
- `stats()` — tokens et coûts cumulés, par tâche et par modèle. Les tentatives ratées
  sont facturées, donc comptées.

Deux bornes, même logique que pour les déplacements : `LLM_TIMEOUT_MS` par appel et
`LLM_BUDGET_MS` pour l'appel entier, reprises comprises. Un modèle qui met trois
minutes à répondre « je ne sais pas » bloque la boucle du bot.

**Le prompt système est le préfixe mis en cache** — chez DeepSeek il fait passer
l'entrée de 0,14 $ à 0,0028 $ le million. N'y mettre que du stable : pas
d'horodatage, pas de position. Tout ce qui change à chaque appel va dans `messages`.

Les pièges d'API des deux fournisseurs (absence de `json_schema` chez DeepSeek,
paramètres d'échantillonnage rejetés, tarifs heures pleines/creuses) sont dans
[`docs/sources-externes.md`](docs/sources-externes.md).

## Conventions

- **Langue** : identifiants en anglais ; commentaires, docs et commits en français
- **Stack** : TypeScript partout, Node 22+, ESM, monorepo pnpm
- **Pas de sur-ingénierie en phase 1-3** : POC d'abord, refacto ensuite. Pas de couche
  d'abstraction avant d'avoir deux cas d'usage réels.
- **Tests** : sur la logique métier de la mémoire du monde uniquement. Ne pas tester
  Mineflayer ni le réseau.
- **LLM** : toute interaction LLM passe par `packages/llm-router` — jamais d'appel
  direct à une API depuis un bot. Il porte le choix du fournisseur et le logging
  tokens/coûts.
- **Secrets** : jamais en dur, jamais commités. Tout passe par `.env` (gitignoré),
  documenté dans `.env.example`.
- **Itération** : chaque phase tourne de bout en bout avant de passer à la suivante.

## Critères de done par phase

1. **Fondations** — bot visible sur BlueMap, pilotable par commandes chat ✅
2. **Bot intelligent** — un objectif en langage naturel exécuté sans intervention
3. **Mémoire du monde** — un bot nomme une zone, un autre y fait référence plus tard
4. **Société** — une ville fondée et construite collectivement, visible au dashboard
5. **Monde vivant** — chronique narrative, régions, factions
