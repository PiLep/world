# Projet : MineSociety — Simulation de société émergente dans Minecraft

> Document de cadrage : la cible et la roadmap. Pour l'état réel du dépôt, les
> commandes et les conventions de travail, voir [`CLAUDE.md`](../CLAUDE.md).

## Vision

Créer une simulation de société vivante dans Minecraft : des bots autonomes pilotés par LLM explorent, construisent, nomment des lieux (villes, régions), collaborent et écrivent leur propre histoire. L'utilisateur observe le monde via un dashboard web (vue satellite + journal des événements) ou visite les constructions en jeu.

Inspiration : Voyager (NVIDIA), Mindcraft, Dwarf Fortress, OGame.

## Contexte technique

- **Hôte** : serveur perso (Umbrel possible pour l'infra légère) + machine avec RTX 5080 (16GB VRAM) pour LLM local
- **LLM** : hybride — modèle local (LM Studio / Ollama, ex: Qwen) pour décisions routinières, Claude API pour planification complexe et moments narratifs
- **Serveur Minecraft** : Paper, `online-mode=false`, accessible uniquement LAN/VPN (Tailscale). Whitelist activée.
- **Bots** : Mineflayer (Node.js) + mineflayer-pathfinder. Évaluer Mindcraft comme base vs boucle custom.
- **Carte** : BlueMap (plugin Paper, vue web 3D temps réel)
- **Mémoire du monde** : SQLite (POC) → Postgres si besoin. Source de vérité de la société.
- **Dashboard** : web app (React + Vite), agrège BlueMap + API mémoire + statut bots

## Architecture cible

```
┌─────────────────────────────────────────────────┐
│                  Dashboard Web                   │
│   BlueMap iframe │ Lieux nommés │ Journal │ Bots │
└────────────┬────────────────────────────────────┘
             │ REST/WS
┌────────────┴────────────┐     ┌─────────────────┐
│      World Memory API    │◄────┤  Agent Manager  │
│  (lieux, événements,     │     │  (1 process,    │
│   découvertes, factions) │     │   N bots)       │
│        SQLite/PG         │     └───┬─────────┬───┘
└─────────────────────────┘         │         │
                              Mineflayer   LLM Router
                                    │      (local/API)
                             ┌──────┴──────┐
                             │ Serveur Paper│
                             │  + BlueMap   │
                             └─────────────┘
```

## Roadmap

### Phase 1 — Fondations ✅ à faire en premier
- [x] Serveur Paper (dernière version stable) + config offline-mode + whitelist
- [x] Installer BlueMap, vérifier la carte web
- [x] Projet Node.js : un bot Mineflayer qui se connecte, se déplace (pathfinder), mine un bloc, chatte
- [x] Script de lancement/arrêt propre (pm2 ou docker-compose)

**Critère de done** : bot visible sur BlueMap, pilotable par commandes chat simples.

### Phase 2 — Premier bot intelligent
- [ ] Boucle agent : état du monde (position, inventaire, entités proches) → prompt LLM → action → exécution Mineflayer
- [ ] Actions haut niveau : `goTo`, `mine(block)`, `craft(item)`, `build(structure)`, `explore(direction)`, `say(msg)`
- [ ] LLM router : local par défaut, escalade API si tâche complexe
- [ ] Objectif test : "construis un abri près de l'eau" réussi de bout en bout

**Critère de done** : un objectif en langage naturel exécuté sans intervention.

### Phase 3 — Mémoire du monde (brique clé)
- [ ] Schéma DB : `places` (nom, type, coords, fondateur, date), `events` (journal), `discoveries`, `bots` (rôle, état, mémoire personnelle)
- [ ] API REST (Fastify/Hono) : CRUD + endpoints de contexte ("qu'y a-t-il autour de x,z ?")
- [ ] Injection de contexte dans les prompts : lieux proches, événements récents, rôle du bot
- [ ] Capacité de nommage : le bot peut créer un lieu nommé (avec garde-fous anti-spam)

**Critère de done** : un bot découvre une zone, la nomme, et un autre bot y fait référence plus tard.

### Phase 4 — Société (2-4 bots)
- [ ] Rôles : Explorateur, Bâtisseur, Mineur (prompts système distincts)
- [ ] Communication inter-bots via chat MC (parsée et loggée en events)
- [ ] Décisions collectives simples : fonder une ville si conditions réunies (ressources, lieu nommé, accord)
- [ ] Dashboard v1 : carte + markers des lieux + liste bots (objectif courant, inventaire) + journal temps réel (WebSocket)

**Critère de done** : une ville fondée, nommée et construite collectivement, visible sur le dashboard.

### Phase 5 — Monde vivant
- [ ] Chronique générée : résumés narratifs périodiques écrits par LLM à partir des events
- [ ] Régions revendiquées, frontières sur la carte
- [ ] Factions / villages multiples, relations entre groupes
- [ ] Routines jour/nuit, économie simple (troc de ressources)
- [ ] Mode spectateur enrichi : timeline de l'histoire du monde

## Conventions & règles pour Claude Code

- **Langue** : code et identifiants en anglais, docs et commits en français acceptés
- **Stack** : TypeScript partout (bots, API, dashboard). Node 22+. Monorepo pnpm workspaces : `packages/agents`, `packages/memory-api`, `packages/dashboard`
- **Qualité** : pas de sur-ingénierie en phase 1-3. POC d'abord, refacto ensuite. Tests sur la logique métier de la mémoire (pas sur Mineflayer)
- **LLM** : toutes les interactions LLM passent par un module `llm-router` unique (switch local/API, logging des tokens/coûts)
- **Sécurité** : jamais de credentials en dur. Serveur MC jamais exposé publiquement en offline-mode
- **Itération** : chaque phase doit tourner de bout en bout avant de passer à la suivante. Privilégier les petits milestones démontrables

## Commandes utiles (à compléter au fil du projet)

```bash
pnpm dev:bot        # lance un bot en mode dev
pnpm dev:api        # lance la memory API
pnpm dev:dashboard  # lance le dashboard
docker compose up   # serveur Paper + BlueMap + Postgres
```

## Ressources

- Mineflayer : https://github.com/PrismarineJS/mineflayer
- Mindcraft (référence/inspiration) : https://github.com/kolbytn/mindcraft
- Voyager (papier) : https://voyager.minedojo.org/
- BlueMap : https://bluemap.bluecolored.de/
- prismarine-viewer (vue drone par bot) : https://github.com/PrismarineJS/prismarine-viewer
