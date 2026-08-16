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
| [ViaVersion](https://modrinth.com/plugin/viaversion) | 5.11.0 | clients récents sur serveur ancien | permet de rejoindre en 26.2 un serveur 1.21.11 |
| [Paper](https://papermc.io/) | 1.21.11 | serveur | 4 versions derrière la dernière, contrainte par mineflayer |
| [Crafty Controller](https://craftycontrol.com/) | 4 | panel sur l'Umbrel | API documentée dans [`../CLAUDE.md`](../CLAUDE.md) |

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

## Comment vérifier une montée de version

1. `pnpm mc:probe` — mineflayer sait-il encore parler au serveur ?
2. `pnpm mc:selftest` sur un bac à sable **plat** — référence sans piège de terrain.
3. `pnpm mc:selftest` sur terrain accidenté vierge — le cas réel.

Comparer aux chiffres consignés dans [`../CLAUDE.md`](../CLAUDE.md). Toute régression
se voit immédiatement ; sans ces mesures, on débogue à l'aveugle — c'est l'erreur qui
a coûté le plus cher jusqu'ici.
