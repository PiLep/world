# Sources externes

Le projet repose presque entièrement sur l'écosystème PrismarineJS. Ce document
recense ce qu'on utilise, ce qu'on en sait, et ce qu'il reste à en tirer.

**Règle de travail** : avant d'écrire une capacité du bot, chercher si un greffon la
fournit. Le minage écrit à la main a coûté une soirée et cassait le ramassage du
butin ; `mineflayer-collectblock` faisait déjà le travail correctement.

## En service

| Dépendance | Version | Rôle | À surveiller |
| --- | --- | --- | --- |
| [`mineflayer`](https://github.com/PrismarineJS/mineflayer) | 4.37.1 | connexion, monde, physique | plafonne à **1.21.11** (`testedVersions`) ; gels de physique non résolus |
| [`mineflayer-pathfinder`](https://github.com/PrismarineJS/mineflayer-pathfinder) | 2.4.5 (patché) | A* et déplacement | **maillon faible** — voir plus bas |
| [`mineflayer-collectblock`](https://github.com/PrismarineJS/mineflayer-collectblock) | 1.6.0 | miner + ramasser | remplace notre minage maison |
| [`mineflayer-tool`](https://github.com/PrismarineJS/mineflayer-tool) | 1.2.0 | choix d'outil | utilisé par collectblock |
| [`@nxg-org/mineflayer-auto-jump`](https://github.com/nxg-org/mineflayer-auto-jump) | 0.8.0 | franchissement d'obstacles | a fait passer le minage de 0/3 à 3/3 sur terrain accidenté |
| [BlueMap](https://bluemap.bluecolored.de/) | 5.16-paper | carte web | version liée à celle de Minecraft |
| [ViaVersion](https://modrinth.com/plugin/viaversion) | 5.11.0 | clients récents sur serveur ancien | couvre jusqu'à MC 26.2 ; **vérifier qu'il est bien chargé** — voir ci-dessous |
| [Paper](https://papermc.io/) | 1.21.11 | serveur | 4 versions derrière la dernière, contrainte par mineflayer |
| [Crafty Controller](https://craftycontrol.com/) | 4 | panel sur l'Umbrel | API documentée dans [`../CLAUDE.md`](../CLAUDE.md) |

### « Outdated server » côté client : vérifier les greffons chargés

Un client plus récent que le serveur affiche **« Outdated server »** et ne se connecte
pas. C'est le symptôme d'un ViaVersion absent — pas d'une incompatibilité de fond.

Le piège est que ce tableau a longtemps listé ViaVersion « en service » alors qu'il
n'avait **jamais été posé sur l'instance `minesociety`** : seul BlueMap y était chargé.
Une dépendance documentée n'est pas une dépendance installée. Le contrôle prend trois
secondes, via la console (`stdin` en texte brut, cf. [`../CLAUDE.md`](../CLAUDE.md)) :

```
plugins
```

La réponse doit lister ViaVersion. Sinon, téléverser le jar dans
`/crafty/servers/<id>/plugins` et **redémarrer** — un greffon ne se charge pas à chaud.

### Le patch pathfinder

`patches/mineflayer-pathfinder@2.4.5.patch` est repris de
[Mindcraft](https://github.com/mindcraft-bots/mindcraft/tree/main/patches), qui
maintient des correctifs pour **exactement notre version**. Il libère des états
internes bloqués (`placing`, contrôle `jump`), corrige les portes et les lianes.

Appliqué par pnpm (`patchedDependencies` dans `pnpm-workspace.yaml`). **À resynchroniser
quand Mindcraft met le sien à jour** : ils rencontrent les mêmes bugs avant nous.

## À évaluer

Par ordre d'intérêt pour la suite :

| Piste | Pourquoi |
| --- | --- |
| [`minecraft-mcp-server`](https://github.com/yuniko-software/minecraft-mcp-server) | serveur MCP mineflayer : donne directement des outils à un LLM, cible de la phase 2. Repose sur le même pathfinder, donc n'améliorera pas la fiabilité des déplacements |
| [`mineflayer-statemachine`](https://github.com/PrismarineJS/mineflayer-statemachine) | comportements composés — utile en phase 4 pour les rôles |
| [`prismarine-viewer`](https://github.com/PrismarineJS/prismarine-viewer) | vue par bot, complément de BlueMap pour le dashboard |
| [`mineflayer-web-inventory`](https://github.com/imharvol/mineflayer-web-inventory) | inventaire dans le dashboard |
| [`mineflayer-auto-eat`](https://github.com/link-discord/mineflayer-auto-eat) | survie autonome, dès que la faim comptera |
| [`mineflayer-armor-manager`](https://github.com/G07cha/MineflayerArmorManager) | idem, avec le PVP |
| [`mineflayer-pvp`](https://github.com/PrismarineJS/mineflayer-pvp) | défense des villages, phase 5 |

Correctif communautaire repéré et **non appliqué** : un garde dans `getMoveJumpUp`
(`movements.js`, ~ligne 315) qui évite de tenter un saut sans surface d'atterrissage.
Il touche le même fichier que le patch Mindcraft — vérifier qu'ils ne se contredisent
pas avant de l'ajouter.

## Écarté après lecture

[`mineflayer-movement`](https://github.com/firejoust/mineflayer-movement) — semblait
la piste évidente pour remplacer la couche de déplacement. Son README la disqualifie :
elle est **complémentaire** du pathfinder, pas un remplacement, et « should not be used
where accuracy is critical (Ie. getting to a specific coordinate) », peu fiable sur
longue distance. Conçue pour le PVP et le suivi de joueur. Ne pas y revenir sans
raison nouvelle.

## Fournisseurs de modèles (phase 2)

Relevé le 16/08/2026. Tout passe par `packages/llm-router` : aucun bot n'appelle une
API de modèle directement.

| | DeepSeek V4-Flash | Claude Opus 5 |
| --- | --- | --- |
| Identifiant | `deepseek-v4-flash` | `claude-opus-5` |
| Endpoint | `api.deepseek.com`, **compatible OpenAI** | SDK `@anthropic-ai/sdk` |
| Contexte | 1 M | 1 M |
| Entrée $/Mtok | 0,0028 (cache) · 0,14 | 5,00 (0,50 en lecture de cache) |
| Sortie $/Mtok | 0,28 | 25,00 |
| Réflexion | `reasoning_effort: low\|high\|max` | active par défaut, `output_config.effort` |
| Sortie structurée | `json_object` **seulement** | `json_schema` natif |

Ce qu'il faut savoir avant d'écrire du code contre ces API :

- **DeepSeek n'a pas de `json_schema`.** Uniquement
  `response_format: {type: 'json_object'}`, qui exige le mot « json » dans le prompt et
  un exemple de format. Leur doc reconnaît que « the API may occasionally return empty
  content ». La validation et la reprise côté client sont donc obligatoires, pas
  optionnelles — c'est ce que fait `completeJson()`.
- **La réflexion interdit `temperature`, `top_p`, `presence_penalty` et
  `frequency_penalty`** chez DeepSeek. Claude Opus 5 rejette également ces paramètres
  (400). Ne pas chercher à régler la créativité par l'échantillonnage : ça se fait dans
  le prompt.
- Le raisonnement revient dans `reasoning_content`, à côté de `content`. Il ne doit
  **pas** être renvoyé au tour suivant, sauf si le tour comportait un appel d'outil.
- **`deepseek-chat` et `deepseek-reasoner` ont été retirés le 24/07/2026** : les
  exemples qui traînent en ligne ne fonctionnent plus.
- Claude Opus 5 peut répondre `stop_reason: 'refusal'` (HTTP 200, `content` vide) :
  toujours tester avant de lire `content[0]`.

### Ce que la première mesure a appris

`pnpm llm:probe` au 16/08/2026, depuis la France. Deux surprises, toutes deux
contre-intuitives et toutes deux encodées depuis :

- **La réflexion coûte bien plus cher en latence qu'en argent.** Sur la voie chaude
  `decide`, effort `low` donnait 8,95 s de médiane avec une étendue de 3,8 à 16,9 s ;
  réflexion coupée, 0,98 s avec une étendue de 0,93 à 1,09 s. C'est l'écart de
  variance qui décide : une boucle d'agent survit à un modèle lent, pas à un modèle
  imprévisible. Le coût suit (÷10), mais il était déjà négligeable.
- **`max_tokens` inclut les tokens de réflexion.** Un plafond serré ne fait pas
  d'économie, il tronque la réponse en plein milieu — et comme la sortie était du
  json, l'échec remontait en erreur de parsing, à mille lieues de la vraie cause.
  DeepSeek le signale par `finish_reason: 'length'`, qu'il faut tester avant de
  chercher ailleurs.
- **Une borne de temps unique est forcément fausse.** L'écart entre les voies est
  d'un facteur cent : 1,2 s pour une décision sans réflexion, 82 s de médiane pour
  une tâche stratégique en effort `max` (jusqu'à 161 s observées). Les 60 s qui
  servaient partout au premier jet tuaient la voie stratégique à chaque appel. Les
  bornes vivent donc dans `ROUTES`, à côté de l'effort qui les justifie.
- **L'effort `max` est abordable justement parce qu'il est lent.** ~$0,0027 l'appel,
  soit 0,03 $/h à raison d'une tâche stratégique toutes les cinq minutes. Ce qui
  écartait Claude, c'était le volume de la boucle chaude : sur une voie sans volume,
  l'argument tombe et le choix du fournisseur redevient ouvert.

### Le piège des tarifs

Les chiffres ci-dessus sont ceux **en vigueur jusqu'au 16/08/2026 15h59 UTC**. DeepSeek
bascule à cette date sur une grille heures pleines / heures creuses :

- heures pleines **01h–04h et 06h–10h UTC**, soit 03h–06h et 08h–12h à Paris ;
- heures pleines facturées **×2** par rapport au tarif creux.

Le nouveau tarif creux de base n'était pas publié au moment du relevé. `cost.ts` encode
la grille horaire et prend les tarifs ci-dessus comme base creuse : **une seule
constante à corriger** une fois le tarif officiel connu. Conséquence pratique : un run
nocturne français (22h–07h) chevauche la première plage pleine.

## Bogues amont qui nous concernent

- [mineflayer #3887](https://github.com/PrismarineJS/mineflayer/issues/3887) — gel de
  la physique en 1.21.11 après un knockback. Ouvert.
- [mineflayer #3882](https://github.com/PrismarineJS/mineflayer/issues/3882) — gel
  après n'importe quel dégât, jusqu'à la mort ou la reconnexion. Ouvert.
- [pathfinder #273](https://github.com/PrismarineJS/mineflayer-pathfinder/issues/273) —
  chemin partiel laissant un objectif actif sans issue. Contourné en bornant
  `searchRadius`.
- [pathfinder #310](https://github.com/PrismarineJS/mineflayer-pathfinder/issues/310) —
  diagonales jugées praticables alors qu'elles sont bloquées.
- [pathfinder #222](https://github.com/PrismarineJS/mineflayer-pathfinder/issues/222) —
  attente infinie face à un bloc incassable. Contourné par nos bornes de temps.
- [pathfinder #227](https://github.com/PrismarineJS/mineflayer-pathfinder/issues/227) —
  blocage sur un trou de 2 blocs si `allowSprinting` est faux et `allowParkour` vrai.
  Nos deux sont vrais, on est hors du cas — à ne pas casser par inadvertance.

## Retours d'expérience sur les agents LLM + mineflayer

Cherchés avant de miser la phase 2 sur la capacité du modèle à compenser des
primitives imparfaites. La réponse de terrain est **oui, à condition que le runtime
soit conçu pour ça**.

### Voyager (NVIDIA), la référence de notre spec

Ne résout pas la navigation non plus. D'après l'analyse de
[TrueAGI](https://medium.com/trueagi/voyager-for-minecraft-under-the-hood-3e6cc7e3cb25) :
« Voyager executes skills for a limited amount of time, so it doesn't stay stuck
forever. However, such cases are not infrequent. For example, Voyager got stuck for
almost 10 minutes **even using the teleport cheat** (for local movement). »

Sa parade quand le pathfinder échoue est de **se relocaliser et réessayer ailleurs**,
et c'est codé en dur, pas appris. Autrement dit : l'état de l'art contourne le
problème, il ne le résout pas. Nos mesures ne traduisent donc pas une faiblesse de
notre code mais une limite du socle, partagée par tous.

### minecraft-agent-swarm — le plus proche de notre cas

Cinq bots simultanés sur un LLM local ([`gpt-oss:20b`, 200 tok/s sur 32 Go de
GPU](https://github.com/JesseRWeigel/minecraft-agent-swarm)). Son architecture de
fiabilité, à reprendre :

- **Bornes emboîtées** : chien de garde de compétence 240 s, d'action 150 s, et chaque
  primitive enveloppée — `pathfinder.goto` 8-30 s, `bot.dig` 12 s, `bot.craft` 20 s,
  conteneurs 10 s. Objectif affiché : « failures are fast, not 4 minutes ».
- **Les échecs sont réinjectés dans le prompt suivant.**
- **Si la même action échoue deux fois de suite, le bot est forcé de changer
  d'approche.** C'est le mécanisme qui compense l'imprévisibilité des primitives.
- **Fail-fast reachability** : une action vérifie qu'elle est bien arrivée avant
  d'enchaîner, au lieu de dérouler des étapes vouées à l'échec.
- **Surveillance des cerveaux figés** : comparer l'horodatage de la dernière décision
  de chaque bot à la dernière ligne de log.
- Leçon centrale : « a single unbounded await on a server response used to freeze a
  bot forever ».

### Ce qu'on en retient pour la phase 2

Déjà en place côté actions : bornes sur chaque action, compte rendu structuré
(`TravelResult`), vérification d'arrivée réelle, plusieurs bots par processus.

Déjà en place côté modèles, dans `packages/llm-router` : bornes emboîtées
(`LLM_TIMEOUT_MS` par appel, `LLM_BUDGET_MS` pour l'appel entier), reprise bornée
avec le motif d'échec renvoyé au modèle, et comptabilité tokens/coûts — y compris
des tentatives ratées, qui sont facturées.

Reste à faire, dans la boucle de décision elle-même : réinjecter les échecs
d'**actions** dans le prompt suivant, forcer un changement d'approche après deux
échecs identiques, et surveiller les cerveaux figés en comparant l'horodatage de la
dernière décision de chaque bot à la dernière ligne de log.

Nos bornes ont été resserrées pour s'aligner sur cette pratique — un modèle qui
replanifie a besoin d'un refus rapide bien plus que d'une tentative acharnée.

## Comment vérifier une montée de version

1. `pnpm mc:probe` — mineflayer sait-il encore parler au serveur ?
2. `pnpm mc:selftest` sur un bac à sable **plat** — référence sans piège de terrain.
3. `pnpm mc:selftest` sur terrain accidenté vierge — le cas réel.

Comparer aux chiffres consignés dans [`../CLAUDE.md`](../CLAUDE.md). Toute régression
se voit immédiatement ; sans ces mesures, on débogue à l'aveugle — c'est l'erreur qui
a coûté le plus cher jusqu'ici.
