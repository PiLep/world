import { LlmRouter, type Task } from '@minesociety/llm-router'
import type { Bot } from 'mineflayer'

import { ActionError, BotActions, isPathInterrupted } from './actions.js'

/**
 * Boucle de décision — le cerveau d'un bot (phase 2).
 *
 * Observer, choisir un outil, l'exécuter, consigner ce qui s'est passé, recommencer.
 * Toute l'intelligence est dans le modèle ; tout ce qui doit être fiable est dans
 * les primitives de `BotActions`.
 *
 * Trois mécanismes repris des essaims d'agents mineflayer existants
 * (cf. `docs/sources-externes.md`), parce qu'ils sont ce qui distingue un bot qui
 * avance d'un bot qui répète la même erreur :
 *
 * 1. **Les échecs sont réinjectés dans le prompt suivant** — un modèle qui ne voit
 *    pas ses échecs les reproduit indéfiniment.
 * 2. **Deux échecs identiques forcent un changement d'approche** — l'outil fautif
 *    est retiré du choix au tour suivant.
 * 3. **Tout est borné** — nombre de tours et temps total, parce qu'une boucle
 *    d'agent sans borne ne s'arrête jamais toute seule.
 */

/** Tours maximum avant d'arrêter, quoi qu'il arrive. */
const MAX_TURNS = 40
/** Budget total de la mission. Au-delà, on rend la main proprement. */
const MISSION_BUDGET_MS = 20 * 60_000
/** Nombre d'entrées de journal montrées au modèle à chaque tour. */
const JOURNAL_WINDOW = 6
/** Échecs identiques consécutifs avant d'interdire l'outil fautif. */
const REPEAT_LIMIT = 2
/** Pause entre deux tours : laisse le monde se stabiliser, évite de saturer l'API. */
const TURN_PAUSE_MS = 400
/**
 * Borne d'un tour, action comprise.
 *
 * Les primitives ont chacune leur borne, mais elles se cumulent : `mine` s'accorde
 * 15 s par bloc, donc `mine(stone, 16)` immobilise la mission quatre minutes.
 * Mesuré au premier essai sur l'Umbrel — 191 s sans le moindre signe de vie, alors
 * que la boucle est censée reprendre la main toutes les quelques secondes. Un tour
 * interrompu reste un tour renseigné : le modèle voit « trop long » et enchaîne.
 */
const TURN_BUDGET_MS: Record<ToolName, number> = {
  mine: 75_000,
  craft: 20_000,
  clearArea: 90_000,
  // Une maison entière enchaîne déblaiement, murs et toiture : trois phases bornées
  // chacune à 55 s. Une borne unique de 75 s la coupait toujours au milieu — même
  // leçon que pour les voies du routeur, une borne par nature de travail.
  buildHouse: 200_000,
  place: 30_000,
  goTo: 60_000,
  explore: 60_000,
  done: 5_000,
}
/**
 * Plafond de blocs minés en un tour. Le modèle demande volontiers 20 ou 30 blocs
 * d'un coup ; mieux vaut plusieurs tours courts, qui lui rendent la main et le
 * laissent corriger, qu'un tour long qui l'aveugle.
 */
const MAX_MINE_PER_TURN = 3
/**
 * Rayon de recherche des cibles de minage, en blocs.
 *
 * Bien plus serré que le défaut de `mine` (64). Mesuré : à 64 blocs le bot part en
 * trek de quarante blocs et le tour entier passe en trajet, sans un seul bloc miné.
 * À 20, soit il y a de quoi travailler sur place, soit il l'apprend en une seconde
 * et se déplace franchement — ce qui est une action bornée et renseignée.
 */
const MINE_RADIUS = 20
/** Rayon d'observation des ressources autour du bot, en blocs. */
const SURVEY_RADIUS = 24

/** Blocs qui intéressent un campement. Inutile de décrire le monde entier. */
const USEFUL_BLOCKS = [
  'oak_log',
  'birch_log',
  'spruce_log',
  'jungle_log',
  'acacia_log',
  'dark_oak_log',
  'dirt',
  'grass_block',
  'stone',
  'cobblestone',
  'sand',
] as const

/**
 * Vocabulaire du modèle.
 *
 * `buildOutline` et `buildSlab` en ont été **retirés** : ils laissaient bâtir par
 * morceaux, donc commencer sans avoir de quoi finir, dériver d'un site à l'autre et
 * abandonner. Trois demi-structures à trois endroits pour une soirée. Il ne reste
 * qu'un `buildHouse` tout-ou-rien ; les deux autres survivent comme rouages internes.
 */
const TOOLS = ['mine', 'craft', 'clearArea', 'buildHouse', 'place', 'goTo', 'explore', 'done'] as const
type ToolName = (typeof TOOLS)[number]

interface Decision {
  readonly tool: ToolName
  readonly reason: string
  readonly block?: string
  readonly count?: number
  readonly x?: number
  readonly y?: number
  readonly z?: number
  readonly size?: number
  readonly height?: number
}

const DECISION_SCHEMA = {
  type: 'object',
  properties: {
    tool: { type: 'string', enum: [...TOOLS], description: "Outil à employer ce tour-ci" },
    reason: { type: 'string', description: 'Une phrase, dite à voix haute dans le chat' },
    block: {
      type: 'string',
      description: 'Nom Minecraft du bloc ou de l’objet, pour mine, craft, buildHouse et place',
    },
    count: { type: 'integer', description: 'Nombre à miner ou à fabriquer' },
    x: { type: 'integer' },
    y: { type: 'integer' },
    z: { type: 'integer' },
    size: { type: 'integer', description: 'Côté du campement, 3 à 9' },
    height: { type: 'integer', description: 'Hauteur des murs, 1 à 4' },
  },
  required: ['tool', 'reason'],
  additionalProperties: false,
}

/**
 * Prompt système : stable d'un tour à l'autre, donc mis en cache par le
 * fournisseur. Rien de variable ici — position, inventaire et journal passent
 * dans le message du tour, sinon le cache ne sert à rien.
 *
 * Les chiffres de fiabilité sont ceux du banc d'essai (`pnpm mc:selftest`). Les
 * donner au modèle vaut mieux que de les lui faire découvrir : il choisit des
 * cibles proches et découpe de lui-même ce qui ne passe pas d'un coup.
 */
const SYSTEM = `Tu es l'esprit d'un bot autonome dans un monde Minecraft partagé.
À chaque tour tu observes, tu choisis un seul outil, et tu en vois le résultat au
tour suivant. Tu travailles seul, sans personne pour te débloquer.

**Tu es un colon sur une terre neuve, pas un bricoleur de passage.** Tu ne poses pas
quelques blocs pour voir : tu transformes la région. Récolter, s'installer, bâtir
pour durer, puis explorer plus loin et recommencer. Ce que tu laisses derrière toi
doit se reconnaître comme l'œuvre de quelqu'un qui compte rester.

Outils :
- mine(block, count)                    miner des blocs et ramasser le butin
- craft(block, count)                   fabriquer ; count est le **nombre d'objets
                                        voulus** (craft(oak_planks, 24) rend 24
                                        planches, en consommant 6 bûches)
- clearArea(x, y, z, size, height)      aplanir : casse et ramasse tout ce qui
                                        dépasse dans l'emprise, sans toucher au sol
- buildHouse(block, x, y, z, size, height)
                                        une maison entière d'un trait : murs, toit,
                                        et la porte si tu en as une en poche. Il
                                        **chiffre avant de commencer** et ne pose
                                        rien s'il te manque du matériau — il te dit
                                        alors combien exactement.
- place(block, x, y, z)                 poser UN objet à un endroit précis. C'est
                                        par là que passent le coffre, l'établi, la
                                        torche. Coordonnées obligatoires.
- goTo(x, y, z)                         se rendre à des coordonnées
- explore(x, z)                         rejoindre un point, sans contrainte d'altitude
- done(reason)                          l'objectif est atteint, tu t'arrêtes

CE QUE TU SAIS DU JEU

Le bois est le matériau de départ. On abat un arbre à mains nues, sans outil, et
ça va vite. Recettes qui comptent :
  1 bûche → 4 planches (oak_log → oak_planks, birch_log → birch_planks, etc.)
  2 planches → 4 bâtons           4 planches → 1 établi (crafting_table)
  8 planches → 1 coffre (chest)   6 planches → 3 portes (spruce_door, oak_door…)
  3 planches + 2 bâtons → 1 pioche en bois
  1 charbon + 1 bâton → 4 torches (torch)
Six bûches font vingt-quatre planches : de quoi monter une maison entière.
Le coffre et la porte demandent un établi à portée : pose-en un avant.

**Regarde tes outils avant de décider** : ils changent ce qui t'est accessible.
  Une hache accélère l'abattage. Une pioche est indispensable à la pierre — sans
  elle, miner stone ou un minerai ne rapporte RIEN, le bloc casse et rien ne tombe.
  Avec une pioche en poche, la pierre devient au contraire une ressource facile.

La pierre (cobblestone) fait d'excellents murs : solide, sobre, et ça se mine vite
avec une pioche. Un joueur qui en a un stock bâtit en pierre sans hésiter, c'est
même plus durable que le bois. Ne t'entête pas à chercher du bois si tu as déjà de
quoi bâtir autrement.

La terre, l'herbe et le sable s'obtiennent à mains nues et se posent partout. Ils
servent à combler un trou, faire une marche, monter vite. Ce sont de mauvais murs
pour un abri qu'on veut habiter : c'est laid et ça se voit. Un joueur n'y a recours
que faute de mieux, en sachant que c'est provisoire.

**Le choix du matériau se fait sur le stock, pas sur le goût.** Regarde le devis,
regarde ton inventaire, et prends ce qui couvre le devis — maintenant, sans aller
chercher quoi que ce soit. À stock équivalent seulement, préfère les planches, puis
le cobblestone, puis la terre. Mais quatre-vingts pierres en poche battent toujours
dix-huit planches et une forêt à traverser.

Corollaire, et c'est là qu'on se plante : **si récolter un matériau échoue deux fois,
il n'est pas disponible ici.** N'insiste pas, ne pars pas plus loin — construis avec
ce que tu as déjà. Un abri en pierre debout ce soir vaut mieux qu'une maison en bois
dont on cherche encore les murs.

Ce que coûte une maison, pour choisir sa taille en connaissance de cause :
  3 de côté, 2 de haut → 23 blocs      5 de côté, 2 de haut → 55 blocs
  3 de côté, 3 de haut → 31 blocs      5 de côté, 3 de haut → 71 blocs

**On dégage avant de bâtir.** Personne ne monte un mur dans une bosse de terrain.
clearArea aplanit l'emprise, ramasse ce qu'il casse — donc te rend des matériaux — et
supprime d'un coup les deux ennuis classiques : « il y a déjà un bloc ici » et « je
suis moi-même sur l'emplacement du mur ». Dégage d'abord, bâtis ensuite, toujours.

**Récolter d'abord, bâtir ensuite. Jamais l'inverse.**

C'est la règle qui compte le plus. Commencer une maison sans avoir de quoi la finir
ne donne pas une demi-maison : ça donne un chantier abandonné, parce qu'entre-temps
tu pars chercher du matériau, tu t'éloignes, et tu ne reviens jamais.

buildHouse est fait pour ça : il refuse de poser un seul bloc tant que le compte n'y
est pas, et il te dit ce qui manque. Le cycle qui marche :

  1. buildHouse   → « il me faut 55 planches, je n'en ai que 18 »
  2. mine + craft → jusqu'à avoir les 55
  3. buildHouse   → murs, toit et porte d'un seul coup
  4. place        → un établi et un coffre à l'intérieur, des torches

Une maison de 5 de côté sur 2 de haut coûte 55 blocs ; une de 3 de côté, 23. Choisis
la taille que tu peux **réellement** approvisionner : petite et finie vaut mieux que
grande et béante. Le sol te sert de plancher, tu n'as pas à en poser un.

Avant d'aller chercher du bois, regarde ce que tu as : des bûches en poche valent
quatre fois plus une fois fabriquées. Transformer d'abord, abattre ensuite si le
compte n'y est toujours pas. Une enceinte de 5 de côté sur 2 de haut demande une
trentaine de blocs.

Ce que la mesure dit de tes outils, et qui doit guider tes choix :
- Les déplacements courts et en terrain dégagé réussissent presque toujours ; les
  trajets longs en terrain accidenté échouent une fois sur deux. Vise près, enchaîne.
- mine ne cherche qu'à 20 blocs autour de toi, et n'en prend que 4 par tour. S'il te
  répond qu'il n'y a rien, c'est qu'il faut te déplacer : sers-toi de la liste des
  ressources ci-dessous, elle te donne la position du plus proche.
- Tu ne peux bâtir qu'avec un bloc que tu as **réellement en poche**. Relis ton
  inventaire avant de choisir. Changer d'essence de bois en cours de route ne mène
  nulle part : fabrique et bâtis avec ce que tu viens d'abattre.
- buildHouse déblaie l'emprise avant de bâtir, tu n'as pas à le faire toi-même.
- **Le chantier se fixe une fois pour toutes.** Sans coordonnées, il se place là où
  tu te tiens la première fois, puis ne bouge plus. Ton observation te le rappelle à
  chaque tour : ne donne d'autres coordonnées que si tu changes vraiment d'endroit.
- Si un bloc te bloque (« il y a déjà dirt »), mine-le puis reprends. Si tu es toi-même
  sur l'emplacement d'un mur, décale-toi d'un ou deux blocs.
- Un tour dure au plus 75 secondes, ensuite l'action est coupée.

Règles de conduite :
- Un seul outil par tour, et une raison courte : elle est dite à voix haute.
- Ne délibère pas, agis. Tu connais le jeu, sers-t'en.
- Bâtis là où tu te trouves si le terrain le permet. Chaque déplacement est un risque.
- Si une action échoue deux fois de la même façon, l'outil te sera retiré : ne
  t'obstine pas, change d'approche avant qu'on t'y force.
- N'appelle done que lorsque le bâtiment est **fini** : plancher, murs, toit, porte,
  et de quoi s'en servir dedans. Quatre murs nus ne sont pas une maison. Un bâtiment
  modeste et achevé vaut mieux qu'un grand chantier laissé en plan.`

interface JournalEntry {
  readonly turn: number
  readonly tool: ToolName
  readonly outcome: string
  readonly failed: boolean
}

export class Brain {
  private readonly journal: JournalEntry[] = []
  private readonly router = new LlmRouter()
  private stopped = false
  /** Centre du chantier, fixé au premier déblaiement ou à la première construction. */
  private site: { x: number; y: number; z: number } | undefined

  constructor(
    private readonly bot: Bot,
    private readonly actions: BotActions,
    private readonly goal: string,
  ) {}

  /** Interrompt la mission. Le tour en cours se termine, puis la boucle sort. */
  halt(): void {
    this.stopped = true
  }

  async run(): Promise<void> {
    const deadline = Date.now() + MISSION_BUDGET_MS
    this.say(`Objectif : ${this.goal}`)

    // Un bot enterré observe un mur de terre et décide n'importe quoi.
    await this.actions.escapeIfTrapped().catch(() => 0)

    for (let turn = 1; turn <= MAX_TURNS; turn += 1) {
      if (this.stopped) return this.say('Mission interrompue.')
      if (Date.now() > deadline) return this.say('Temps imparti écoulé, je m’arrête.')

      let decision: Decision
      try {
        decision = await this.decide(turn)
      } catch (error) {
        // Le modèle n'a pas répondu : réessayer au tour suivant est plus utile
        // que d'abandonner la mission pour un 500 passager.
        console.error(`[${this.bot.username}] tour ${turn} — pas de décision :`, error)
        this.record(turn, 'done', `le modèle n'a pas répondu : ${describe(error)}`, true)
        continue
      }

      if (decision.tool === 'done') {
        return this.say(`Terminé : ${decision.reason}`)
      }

      this.say(decision.reason)
      const { outcome, failed } = await this.executeBounded(decision)
      this.record(turn, decision.tool, outcome, failed)
      console.log(`[${this.bot.username}] ${turn}. ${decision.tool} → ${outcome}`)

      await sleep(TURN_PAUSE_MS)
    }

    this.say('J’ai atteint ma limite de tours, je m’arrête là.')
  }

  /**
   * Demande la prochaine action au modèle.
   *
   * Passe par la voie `plan` quand le bot patine : replanifier demande de la
   * réflexion, décider du prochain geste n'en demande pas. C'est exactement la
   * répartition mesurée — 1,2 s pour un réflexe, une dizaine de secondes pour un
   * plan, et on ne paie la seconde que quand la première ne suffit plus.
   */
  private async decide(turn: number): Promise<Decision> {
    const forbidden = this.repeatedFailure()
    const task: Task = forbidden ? 'plan' : 'decide'

    const completion = await this.router.completeJson<Decision>({
      task,
      system: SYSTEM,
      messages: [{ role: 'user', content: this.observe(turn, forbidden) }],
      schema: DECISION_SCHEMA,
      parse: (value) => parseDecision(value, forbidden),
    })
    return completion.data
  }

  /** Outil ayant échoué de la même façon `REPEAT_LIMIT` fois d'affilée. */
  private repeatedFailure(): ToolName | undefined {
    const recent = this.journal.slice(-REPEAT_LIMIT)
    if (recent.length < REPEAT_LIMIT) return undefined
    const [first] = recent
    if (!first?.failed) return undefined
    const identical = recent.every(
      (entry) => entry.failed && entry.tool === first.tool && entry.outcome === first.outcome,
    )
    return identical ? first.tool : undefined
  }

  /** Message du tour : tout ce qui change, et rien d'autre. */
  private observe(turn: number, forbidden: ToolName | undefined): string {
    const { x, y, z } = this.bot.entity.position
    const [px, py, pz] = [Math.round(x), Math.round(y), Math.round(z)]
    const ground = this.bot.blockAt(this.bot.entity.position.offset(0, -1, 0))?.name ?? 'inconnu'

    const inventory = this.actions.inventory()
    const carried =
      inventory.length > 0
        ? inventory.map((item) => `${item.name} ×${item.count}`).join(', ')
        : 'vide'

    const lines = [
      `Objectif : ${this.goal}`,
      `Tour ${turn} sur ${MAX_TURNS}.`,
      '',
      `Tu es en ${px} ${py} ${pz}, posé sur ${ground}. Ciel ${this.actions.hasSkyAccess() ? 'dégagé' : 'bouché — tu es sous terre ou couvert'}.`,
      ...(this.site
        ? [
            `Chantier en cours, centré en ${this.site.x} ${this.site.y} ${this.site.z} : ` +
              `dégager et bâtir s'y rapportent tant que tu ne donnes pas d'autres coordonnées.`,
          ]
        : []),
      `En poche : ${carried}`,
      '',
      this.quote(inventory),
      '',
      `Ressources à ${SURVEY_RADIUS} blocs : ${this.survey()}`,
    ]

    if (this.journal.length > 0) {
      lines.push('', 'Ce que tu as déjà tenté :')
      for (const entry of this.journal.slice(-JOURNAL_WINDOW)) {
        lines.push(`  ${entry.turn}. ${entry.tool} → ${entry.outcome}`)
      }
    }

    if (forbidden) {
      lines.push(
        '',
        `⚠ ${forbidden} a échoué deux fois de suite de la même façon. Cet outil t'est ` +
          `retiré pour ce tour : trouve une autre voie, ne redemande pas la même chose.`,
      )
    }

    lines.push('', 'Quel est ton prochain geste ?')
    return lines.join('\n')
  }

  /**
   * Devis de construction confronté à l'inventaire, à chaque tour.
   *
   * Trois fois de suite, la règle « bâtis avec ce que tu as » écrite en prose n'a
   * pas tenu : le bot a fini par miner du cobblestone alors qu'il en avait
   * quatre-vingts en poche. Une préférence rédigée est réversible d'un tour à
   * l'autre ; un tableau chiffré ne l'est pas. Même leçon que pour le chantier
   * persistant — ce qui doit contraindre appartient au harnais, pas au prompt.
   */
  private quote(inventory: readonly { name: string; count: number }[]): string {
    const small = BotActions.houseBill(3, 2)
    const large = BotActions.houseBill(5, 2)

    const buildable = inventory.filter(
      (item) =>
        this.bot.registry.blocksByName[item.name] !== undefined && item.count >= small.total,
    )

    const lines = [
      `Devis : maison de 3 côtés = ${small.total} blocs, de 5 côtés = ${large.total} blocs.`,
    ]
    if (buildable.length === 0) {
      lines.push(
        `Aucun matériau en quantité suffisante pour l'instant : il t'en faut ${small.total} d'un même type.`,
      )
    } else {
      lines.push(
        'Tu peux bâtir DÈS MAINTENANT en : ' +
          buildable
            .map(
              (item) =>
                `${item.name} ×${item.count}` +
                (item.count >= large.total ? ' (jusqu’à 5 côtés)' : ' (3 côtés)'),
            )
            .join(', ') +
          '. Inutile d’en récolter davantage.',
      )
    }
    return lines.join('\n')
  }

  /** Ce qu'il y a à portée, vu comme un tas de ressources et non comme un paysage. */
  private survey(): string {
    const found: string[] = []
    for (const name of USEFUL_BLOCKS) {
      const type = this.bot.registry.blocksByName[name]
      if (!type) continue
      const positions = this.bot.findBlocks({
        matching: type.id,
        maxDistance: SURVEY_RADIUS,
        count: 64,
      })
      if (positions.length === 0) continue

      const nearest = positions[0]
      const suffix = nearest ? ` (le plus proche en ${nearest.x} ${nearest.y} ${nearest.z})` : ''
      found.push(`${name} ×${positions.length}${positions.length === 64 ? '+' : ''}${suffix}`)
    }
    return found.length > 0 ? found.join(', ') : 'rien d’exploitable en vue'
  }

  /**
   * Exécute la décision sous borne de temps.
   *
   * `stop()` sur expiration : sans lui, l'action continue en arrière-plan et le
   * tour suivant démarre par-dessus, deux ordres se disputant le même bot.
   */
  private async executeBounded(decision: Decision): Promise<{ outcome: string; failed: boolean }> {
    const budget = TURN_BUDGET_MS[decision.tool]
    let timer: ReturnType<typeof setTimeout> | undefined
    const expiry = new Promise<{ outcome: string; failed: boolean }>((resolve) => {
      timer = setTimeout(() => {
        this.actions.stop()
        resolve({
          outcome: `trop long (plus de ${budget / 1000} s), j'ai interrompu — vise plus petit ou plus près`,
          failed: true,
        })
      }, budget)
    })

    try {
      return await Promise.race([this.execute(decision), expiry])
    } finally {
      clearTimeout(timer)
    }
  }

  /** Exécute la décision et rend un compte rendu destiné au tour suivant. */
  private async execute(decision: Decision): Promise<{ outcome: string; failed: boolean }> {
    try {
      switch (decision.tool) {
        case 'mine': {
          const block = require_(decision.block, 'block')
          const count = Math.min(Math.max(decision.count ?? 1, 1), MAX_MINE_PER_TURN)
          const mined = await this.actions.mine(block, count, MINE_RADIUS)
          return { outcome: `${mined} × ${block} miné(s) et ramassé(s)`, failed: false }
        }
        case 'craft': {
          const item = require_(decision.block, 'block')
          const made = await this.actions.craft(item, decision.count ?? 4)
          // L'inventaire complet dans le compte rendu : c'est ce qui permet au
          // modèle de décider s'il peut bâtir ou s'il doit encore fabriquer.
          const carried = this.actions
            .inventory()
            .map((entry) => `${entry.name} ×${entry.count}`)
            .join(', ')
          return { outcome: `${made} × ${item} fabriqué(s). En poche : ${carried}`, failed: false }
        }
        case 'clearArea': {
          const { x, y, z } = this.siteFor(decision)
          const result = await this.actions.clearArea(
            x,
            y,
            z,
            clamp(decision.size ?? 5, 3, 9),
            clamp(decision.height ?? 3, 1, 4),
          )
          return {
            outcome:
              `terrain dégagé en ${x} ${y} ${z} : ${result.placed} bloc(s) enlevé(s)` +
              (result.outOfReach > 0 ? `, ${result.outOfReach} hors de portée` : '') +
              (result.stoppedBy ? ` — ${result.stoppedBy}` : ''),
            failed: false,
          }
        }
        case 'buildHouse': {
          const block = require_(decision.block, 'block')
          const { x, y, z } = this.siteFor(decision)
          const result = await this.actions.buildHouse(
            block,
            x,
            y,
            z,
            clamp(decision.size ?? 5, 3, 9),
            clamp(decision.height ?? 2, 2, 4),
          )
          if (result.missing > 0) {
            // Rien n'a été posé : c'est un devis, pas un échec de construction.
            return { outcome: result.stoppedBy ?? `il me manque ${result.missing} blocs`, failed: true }
          }
          return {
            outcome:
              `maison en ${block} en ${x} ${y} ${z} : ${result.wallsPlaced} blocs de mur, ` +
              `${result.roofPlaced} de toit${result.doorPlaced ? ', porte posée' : ', pas de porte en poche'}` +
              (result.finished ? ' — elle est close.' : ' — encore incomplète') +
              (result.stoppedBy ? ` (${result.stoppedBy})` : ''),
            failed: !result.finished,
          }
        }
        case 'place': {
          const block = require_(decision.block, 'block')
          if (decision.x === undefined || decision.y === undefined || decision.z === undefined) {
            return {
              outcome: 'place exige des coordonnées x, y et z précises — dis où exactement.',
              failed: true,
            }
          }
          const ok = await this.actions.place(block, decision.x, decision.y, decision.z)
          return {
            outcome: ok
              ? `${block} posé en ${decision.x} ${decision.y} ${decision.z}`
              : `la pose de ${block} en ${decision.x} ${decision.y} ${decision.z} n'a pas pris`,
            failed: !ok,
          }
        }
        case 'goTo': {
          const { x, y, z } = this.here(decision)
          const trip = await this.actions.goTo(x, y, z)
          return {
            // La position **réelle**, jamais celle demandée. Observé en jeu : le
            // trajet annonçait « arrivé en 27 70 12 » alors que le bot était en
            // 25 70 12, et le modèle décidait ensuite sur une position fausse — il
            // relançait la construction sans comprendre pourquoi rien ne bougeait.
            outcome: trip.arrived
              ? `arrivé, je suis en ${this.position()}`
              : `arrêté à ${trip.remaining} blocs du but après ${trip.travelled} parcourus, je suis en ${this.position()} — ${trip.stoppedBy ?? 'raison inconnue'}`,
            failed: !trip.arrived,
          }
        }
        case 'explore': {
          const { x, z } = this.here(decision)
          const trip = await this.actions.explore(x, z)
          return {
            outcome: trip.arrived
              ? `arrivé, je suis en ${this.position()}`
              : `arrêté à ${trip.remaining} blocs du but après ${trip.travelled} parcourus, je suis en ${this.position()} — ${trip.stoppedBy ?? 'raison inconnue'}`,
            failed: !trip.arrived,
          }
        }
        default:
          // `done` est traité par la boucle avant d'arriver ici ; tout autre outil
          // aurait été refusé à la validation. Ce cas ne devrait jamais survenir.
          throw new Error(`outil non exécutable : ${decision.tool}`)
      }
    } catch (error) {
      if (isPathInterrupted(error)) return { outcome: 'action interrompue', failed: false }
      if (error instanceof ActionError) return { outcome: error.message, failed: true }
      throw error
    }
  }

  /** Position réelle du bot, arrondie — à mettre dans tout compte rendu de trajet. */
  private position(): string {
    const { x, y, z } = this.bot.entity.position
    return `${Math.round(x)} ${Math.round(y)} ${Math.round(z)}`
  }

  /** Coordonnées demandées, à défaut celles du bot — aller ici est le défaut sûr. */
  private here(decision: Decision): { x: number; y: number; z: number } {
    const position = this.bot.entity.position
    return {
      x: decision.x ?? Math.round(position.x),
      y: decision.y ?? Math.round(position.y),
      z: decision.z ?? Math.round(position.z),
    }
  }

  /**
   * Centre du chantier en cours.
   *
   * Sans coordonnées explicites, `here()` rend la position du bot — qui dérive à
   * chaque déplacement. Observé en jeu : quatre déblaiements de suite à quatre
   * centres différents, le bot élargissant sans fin au lieu de finir une emprise.
   * Le chantier est donc mémorisé ici, et reste le défaut tant que le modèle ne
   * demande pas explicitement un autre endroit. Le rappeler dans le prompt ne
   * suffisait pas : c'est un état, pas une consigne.
   */
  private siteFor(decision: Decision): { x: number; y: number; z: number } {
    const explicit = decision.x !== undefined && decision.z !== undefined
    if (explicit || !this.site) {
      this.site = this.here(decision)
    }
    return this.site
  }

  private record(turn: number, tool: ToolName, outcome: string, failed: boolean): void {
    this.journal.push({ turn, tool, outcome, failed })
  }

  /** Dit à voix haute : c'est ce qui rend la mission lisible depuis le jeu. */
  private say(message: string): void {
    console.log(`[${this.bot.username}] ${message}`)
    this.bot.chat(message.slice(0, 256))
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Ramène une dimension dans ses bornes plutôt que de refuser le tour.
 *
 * Mesuré : le modèle a demandé une emprise hors bornes et perdu un tour entier sur
 * « la taille doit être un entier entre 3 et 9 ». Un refus de validation coûte le
 * même prix qu'un échec de terrain, pour une intention parfaitement claire. Même
 * traitement que le nombre de blocs minés par tour.
 */
const clamp = (value: number, low: number, high: number) =>
  Math.min(Math.max(Math.round(value), low), high)

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

function require_<T>(value: T | undefined, field: string): T {
  if (value === undefined) throw new Error(`champ « ${field} » manquant`)
  return value
}

/**
 * Valide la décision du modèle.
 *
 * Lever ici fait repartir le routeur avec le motif : c'est la seule garantie côté
 * DeepSeek, qui ne sait pas appliquer un schéma JSON.
 */
function parseDecision(value: unknown, forbidden: ToolName | undefined): Decision {
  if (typeof value !== 'object' || value === null) throw new Error('la réponse n’est pas un objet')
  const raw = value as Record<string, unknown>

  const tool = raw['tool']
  if (typeof tool !== 'string' || !TOOLS.includes(tool as ToolName)) {
    throw new Error(`outil inconnu : ${JSON.stringify(tool)}. Choisis parmi ${TOOLS.join(', ')}`)
  }
  if (tool === forbidden) {
    throw new Error(`${tool} t'est retiré pour ce tour, il vient d'échouer deux fois. Choisis autre chose.`)
  }

  const reason = raw['reason']
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    throw new Error('champ « reason » manquant')
  }

  const number = (key: string): number | undefined => {
    const found = raw[key]
    if (found === undefined || found === null) return undefined
    if (typeof found !== 'number' || !Number.isFinite(found)) {
      throw new Error(`champ « ${key} » doit être un nombre`)
    }
    return Math.round(found)
  }

  const block = raw['block']
  if (block !== undefined && typeof block !== 'string') {
    throw new Error('champ « block » doit être une chaîne')
  }
  if ((tool === 'mine' || tool === 'buildHouse' || tool === 'place') && typeof block !== 'string') {
    throw new Error(`${tool} exige un champ « block »`)
  }

  return {
    tool: tool as ToolName,
    reason: reason.trim(),
    ...(typeof block === 'string' ? { block } : {}),
    ...(number('count') !== undefined ? { count: number('count') } : {}),
    ...(number('x') !== undefined ? { x: number('x') } : {}),
    ...(number('y') !== undefined ? { y: number('y') } : {}),
    ...(number('z') !== undefined ? { z: number('z') } : {}),
    ...(number('size') !== undefined ? { size: number('size') } : {}),
    ...(number('height') !== undefined ? { height: number('height') } : {}),
  }
}
