import type { Bot } from 'mineflayer'
import pathfinderModule, { Movements, pathfinder as pathfinderPlugin } from 'mineflayer-pathfinder'
// `goals` déstructuré ci-dessous n'est qu'une valeur : l'espace de noms de types
// doit être importé à part pour pouvoir écrire `Goal` en position de type.
import type { goals as goalTypes } from 'mineflayer-pathfinder'
import { loader as autoJumpPlugin } from '@nxg-org/mineflayer-auto-jump'
import { plugin as collectBlockPlugin } from 'mineflayer-collectblock'
import { plugin as toolPlugin } from 'mineflayer-tool'
import { Vec3 as Vec3Ctor } from 'vec3'
import type { Vec3 } from 'vec3'

// `goals` n'est pas repéré comme export nommé par l'interop CJS→ESM de Node
// (cjs-module-lexer ne le voit pas), contrairement à `pathfinder` et `Movements`.
// `import { goals }` compile mais explose au runtime : passer par l'export défaut.
const { goals } = pathfinderModule

/**
 * Vocabulaire d'actions haut niveau du bot.
 *
 * C'est la couche que la boucle LLM de la phase 2 appellera : chaque méthode est
 * autonome, interruptible via `stop()`, et signale ses échecs par `ActionError`
 * (message destiné à être renvoyé tel quel dans le chat ou au modèle).
 */

/**
 * Issue d'un déplacement.
 *
 * Un outil LLM tout-ou-rien est pauvre : « je n'y arrive pas » ne dit ni jusqu'où le
 * bot est allé, ni ce qui l'a stoppé, donc le modèle ne peut ni réessayer autrement ni
 * choisir une autre cible. On rend donc toujours un compte rendu, y compris en cas
 * d'arrêt prématuré — le terrain empêche parfois d'arriver, jamais de renseigner.
 */
export interface TravelResult {
  readonly arrived: boolean
  /** Blocs réellement parcourus depuis le point de départ. */
  readonly travelled: number
  /** Distance horizontale restant jusqu'à la cible. */
  readonly remaining: number
  /** Ce qui a interrompu la progression, quand le bot n'est pas arrivé. */
  readonly stoppedBy?: string
}

/**
 * Issue d'une construction.
 *
 * Même principe que `TravelResult` : une pose ratée sur trente n'est pas un échec,
 * et le modèle a besoin de savoir *ce qui* a manqué — des matériaux, de la place,
 * ou un terrain qui refuse la pose — pour corriger plutôt que répéter.
 */
export interface BuildResult {
  readonly placed: number
  readonly requested: number
  /** Positions déjà occupées, comptées comme acquises et non comme des échecs. */
  readonly alreadyThere: number
  /** Positions hors de portée depuis là où se tient le bot. */
  readonly outOfReach: number
  /** L'inventaire s'est vidé en cours de route. */
  readonly outOfMaterial: boolean
  readonly stoppedBy?: string
}

/** Ce que coûte une maison, en blocs du matériau choisi. */
export interface HouseBill {
  readonly walls: number
  readonly roof: number
  readonly total: number
}

export interface HouseResult {
  readonly bill: HouseBill
  /** Blocs manquants en poche. Non nul, rien n'a été posé — c'est délibéré. */
  readonly missing: number
  readonly wallsPlaced: number
  readonly roofPlaced: number
  readonly doorPlaced: boolean
  readonly finished: boolean
  readonly stoppedBy?: string
}

/** Échec « attendu » d'une action — à afficher, pas à faire remonter en crash. */
export class ActionError extends Error {
  override readonly name = 'ActionError'
}

/**
 * Vrai si l'échec vient de l'annulation du trajet — le cas normal quand une
 * nouvelle consigne interrompt la précédente. Le type est porté par `error.name`,
 * pas par le message.
 */
const INTERRUPTIONS = new Set(['GoalChanged', 'PathStopped'])

export function isPathInterrupted(error: unknown): boolean {
  return error instanceof Error && INTERRUPTIONS.has(error.name)
}

/** Portée de recherche d'un bloc, en blocs. Au-delà, le monde n'est pas chargé. */
const SEARCH_RADIUS = 64
/**
 * Au-delà, on considère le trajet perdu. Le pathfinder ne se déclare jamais en
 * échec quand le bot s'englue (typiquement dans l'eau) : sans cette borne, une
 * action ne rend jamais la main — inexploitable pour une boucle LLM.
 *
 * Bornes calées sur la pratique des essaims d'agents LLM sur mineflayer, qui
 * enveloppent chaque primitive (`goto` 8-30 s, `dig` 12 s, `craft` 20 s) pour que
 * « failures are fast, not 4 minutes ». Un modèle qui replanifie a besoin d'un refus
 * rapide bien plus que d'une tentative acharnée.
 */
const NAVIGATION_TIMEOUT_MS = 15_000
/**
 * Budget total d'un déplacement, bonds compris.
 *
 * Un outil qui met cent secondes à répondre « je n'y arrive pas » est inexploitable :
 * le modèle attend, ne peut rien tenter d'autre, et l'utilisateur croit le bot planté.
 * Mieux vaut un refus net et rapide, que l'appelant peut convertir en autre chose.
 */
const TRAVEL_BUDGET_MS = 30_000
/** Temps supplémentaire accordé au percement, une fois le pathfinder en échec. */
const TUNNEL_BUDGET_MS = 15_000
/** Distance à laquelle on considère le percement arrivé à destination. */
const TUNNEL_ARRIVAL = 3

/**
 * Détection d'enlisement.
 *
 * mineflayer peut rester coincé avec `onGround = false` sur un sol pourtant plein :
 * sa physique le croit en l'air, applique une accélération aérienne sans effet, et
 * le bot pousse dans le vide indéfiniment. Le pathfinder, lui, croit avancer — il
 * ne signalera jamais d'échec. Mesuré : `fwd=1 spr=1 vel=0.000 onGround=0` figé
 * plus de 40 s sur de l'herbe plate, sans le moindre obstacle.
 */
const WEDGE_SAMPLE_MS = 1_000
/** En dessous, on considère que le bot n'a pas bougé entre deux mesures. */
const WEDGE_MIN_MOVE = 0.4
/** Nombre de mesures immobiles consécutives avant de conclure à l'enlisement. */
const WEDGE_SAMPLES = 4
/** Tentatives de dégagement avant d'abandonner le trajet. */
const MAX_UNWEDGE_ATTEMPTS = 3
/** Durée du saut en avant tenté pour franchir une marche, en millisecondes. */
const UNWEDGE_HOP_MS = 600

/**
 * Longueur maximale d'un bond de navigation, en blocs.
 *
 * Un objectif lointain fait chercher au pathfinder un chemin complet qu'il ne tient
 * pas : il se déclare « stuck » au bout de 3,5 s sur un nœud, réinitialise, recalcule
 * le même chemin, et le bot n'arrive jamais — mesuré 86 réinitialisations pour 179
 * chemins trouvés. Découper le trajet en bonds courts borne la recherche et redonne
 * un objectif atteignable après chaque aléa.
 */
const HOP_DISTANCE = 8
/** En deçà, on vise directement : découper coûterait plus qu'il ne rapporte. */
const MIN_TRIP_TO_SPLIT = 14
/** Garde-fou : au-delà, on considère que le trajet n'aboutira pas. */
const MAX_HOPS = 16
/** En deçà, le bond n'a rien donné. */
const HOP_MIN_PROGRESS = 2
/** Bonds consécutifs sans progrès avant de renoncer. */
const MAX_STALLED_HOPS = 4
/**
 * Décalages latéraux essayés successivement quand un bond échoue, en blocs.
 * Commence droit devant, puis alterne de part et d'autre en s'écartant.
 */
const DETOUR_OFFSETS = [0, 6, -6, 10, -10] as const

/**
 * Percement en dernier recours.
 *
 * Quand ni le trajet direct ni les contournements ne passent, le bot creuse droit
 * vers la cible. C'est lent et ça marque le paysage, mais ça rend le déplacement
 * indépendant du relief : le pathfinder échoue sur les reliefs accidentés, un tunnel
 * non.
 */
const TUNNEL_MAX_STEPS = 24
/** Temps de poussée après avoir dégagé un pas, en millisecondes. */
const TUNNEL_STEP_MS = 500
/** On ne perce pas vers un liquide : inonder la galerie noie le bot. */
const TUNNEL_FORBIDDEN = new Set(['water', 'lava'])

/** Profondeur maximale de désenterrement, en blocs. */
const ESCAPE_MAX_DEPTH = 24
/** En deçà de ce dégagement au-dessus de la tête, le bot est considéré enfermé. */
const ENCLOSED_HEADROOM = 3

/**
 * Portée de pose, en blocs.
 *
 * Le serveur rejette une pose au-delà d'environ 5 blocs ; on se donne une marge
 * pour que le bot n'ait pas à se replacer au bloc près — chaque déplacement est
 * une occasion de se coincer, et c'est le point faible mesuré.
 */
const PLACE_REACH = 3.5
/**
 * `bot.placeBlock` peut ne jamais se résoudre : même remède que pour le minage.
 *
 * Serré à 1,5 s après mesure. Une pose réussie est un aller-retour réseau — deux
 * cents millisecondes. Ce délai ne sert donc qu'aux poses qui **échouent en
 * silence**, et sa vraie fonction est de les abandonner vite : à 5 s, une dalle de
 * 25 blocs dont la moitié échoue épuisait tout le budget de construction pour
 * quatre blocs posés. Le coût d'un échec pèse ici plus lourd que celui d'un succès.
 */
const PLACE_TIMEOUT_MS = 1_500
/**
 * Budget d'une construction.
 *
 * Mesuré sur l'Umbrel : une pose coûte ~1,5 s (rotation du regard, confirmation
 * serveur, vérification), donc une enceinte de trente blocs dépasse la borne de
 * tour du cerveau et se fait couper avec un message inutile. On borne ici, plus
 * bas, pour que ce soit **ce** compte rendu qui parle — il dit ce qui reste à faire.
 */
const BUILD_BUDGET_MS = 55_000
/**
 * Délai laissé au serveur pour confirmer la pose avant vérification.
 *
 * Serré volontairement : c'est le coût par bloc qui décide si une enceinte se bâtit
 * en un tour ou en trois. La vérification qui suit rattrape les cas où le serveur
 * n'a pas encore répondu — au pire un bloc est compté manquant et reposé au tour
 * suivant, ce qui est sans conséquence puisque la construction est idempotente.
 */
const PLACE_SETTLE_MS = 80
/** Borne d'une fabrication. Comme `dig` et `placeBlock`, elle peut ne pas revenir. */
const CRAFT_TIMEOUT_MS = 8_000
/** Blocs qu'une pose peut remplacer sans dommage. */
const REPLACEABLE = new Set(['air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'snow'])
/** Distance en deçà de laquelle poser un bloc emmurerait le bot lui-même. */
const SELF_CLEARANCE = 1.2

/** Budget de temps par bloc confié à collectblock (trajet + outil + creusage + ramassage). */
const COLLECT_TIMEOUT_MS = 15_000
/** Fréquence de vérification de l'état du monde pendant un minage. */
const COLLECT_POLL_MS = 400
/** Rayon de récupération des objets tombés après un minage, en blocs. */
const DROP_PICKUP_RADIUS = 12
/** Temps accordé au ramassage, en plus du budget de minage lui-même. */
const DROP_PICKUP_TIMEOUT_MS = 6_000
/** Borne d'un creusage isolé pendant un déblaiement. */
const DIG_TIMEOUT_MS = 4_000
/**
 * Hauteur maximale d'une cible de minage au-dessus des pieds du bot.
 *
 * Deux blocs : le sommet de sa propre taille. Au-delà il faudrait grimper, ce que
 * le bot ne sait pas faire — et il n'échoue pas franchement pour autant, il tourne
 * autour de l'arbre jusqu'à ce que le budget expire.
 */
const MINE_REACH_UP = 2
/** Profondeur maximale d'une cible sous les pieds, pour ne pas se creuser un puits. */
const MINE_REACH_DOWN = 2

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Sentinelle interne : le bot est immobile alors que le pathfinder croit avancer. */
class Wedged extends Error {}


/** Sentinelle interne : distingue l'expiration du délai d'un échec du pathfinder. */
class NavigationTimeout extends Error {}

/**
 * Rayon de recherche de l'A*, en blocs.
 *
 * Le défaut de pathfinder est -1, c'est-à-dire **non borné**. Sur un monde où des
 * centaines de colonnes de chunks sont chargées, l'A* n'aboutit alors quasiment
 * jamais : il rend des chemins partiels qu'il recalcule à chaque tick, et le bot
 * avance de quelques nœuds avant que tout reparte de zéro. Mesuré sur un trajet de
 * 18 blocs : 568 `path_update: partial` pour 10 `success`, contre 19 `success` et
 * zéro partiel une fois borné à 64.
 */
const PATH_SEARCH_RADIUS = 64

/**
 * Charge les greffons dont dépendent les actions. À appeler juste après `createBot`.
 *
 * `mineflayer-collectblock` remplace tout un minage écrit à la main : il enchaîne le
 * trajet, le choix de l'outil (via `mineflayer-tool`), le creusage et le ramassage du
 * butin — c'est-à-dire précisément les trois points sur lesquels la version maison
 * échouait, dont les bûches cassées mais jamais mises en poche.
 */
export function installBotPlugins(bot: Bot): void {
  bot.loadPlugin(pathfinderPlugin)
  bot.loadPlugin(toolPlugin)
  bot.loadPlugin(collectBlockPlugin)
  bot.loadPlugin(autoJumpPlugin)
}

/** Applique la politique de déplacement et de recherche. À appeler après `spawn`. */
export function configurePathfinder(bot: Bot): void {
  const movements = createMovements(bot)
  bot.pathfinder.setMovements(movements)
  // collectblock pilote lui aussi le pathfinder : même politique des deux côtés.
  bot.collectBlock.movements = movements
  // Documenté au README de pathfinder, mais absent de son `index.d.ts`.
  ;(bot.pathfinder as typeof bot.pathfinder & { searchRadius: number }).searchRadius =
    PATH_SEARCH_RADIUS

  // Le pathfinder coupe `forward` dès qu'aucun de ses tests physiques ne passe, et
  // reste planté devant une marche d'un bloc — cas dominant sur terrain accidenté,
  // où l'on a mesuré 13/13 en monde plat contre 1/16 en taïga. `auto-jump` franchit
  // ces ruptures indépendamment du pathfinder.
  bot.autoJumper.setOpts({
    // Ne sauter que face à un vrai obstacle, pas à chaque bord de bloc : un bot qui
    // sautille en permanence dérape et rate ses cibles de minage.
    strictBlockCollision: true,
    jumpOnAllEdges: false,
    maxBlockOffset: 1,
  })
  bot.autoJumper.enable()
}

/**
 * Politique de déplacement du bot.
 *
 * Les valeurs par défaut de pathfinder supposent un bot jetable ; les nôtres vivent
 * longtemps dans un monde partagé, donc on évite ce dont on ne sait pas revenir.
 */
export function createMovements(bot: Bot): Movements {
  const movements = new Movements(bot)

  // `liquidCost` existe à l'exécution mais manque dans les types publiés.
  const tunable = movements as Movements & { liquidCost: number }
  // Par défaut l'eau coûte autant que la terre ferme : le bot plonge dedans et s'y
  // englue, la nage du pathfinder étant peu fiable. On la rend chère, pas interdite.
  tunable.liquidCost = 8

  // Par défaut, une chute dans un liquide est acceptée quelle que soit sa hauteur.
  movements.infiniteLiquidDropdownDistance = false
  // La doc de pathfinder le présente comme utile pour gravir les reliefs. Mesuré :
  // c'est l'inverse. Activé, le bot passe son temps à poser et casser des blocs, ce
  // qui réinitialise le chemin (111 `block_updated` en une campagne) et fait tomber
  // le score de 5/16 à 1/16 sur le même terrain.
  movements.allow1by1towers = false

  return movements
}

export class BotActions {
  constructor(private readonly bot: Bot) {}

  /** Se rend à des coordonnées absolues, à `range` blocs près. */
  async goTo(x: number, y: number, z: number, range = 1): Promise<TravelResult> {
    const description = `atteindre ${Math.round(x)} ${Math.round(y)} ${Math.round(z)}`
    // Même découpage que `explore` : au-delà d'une douzaine de blocs, un objectif
    // unique fait tourner le pathfinder en rond au lieu d'échouer franchement.
    return this.travel(x, z, description, () => new goals.GoalNear(x, y, z, range), y)
  }

  /**
   * Se dirige vers une colonne (x, z), sans contrainte d'altitude.
   *
   * À préférer à `goTo` dès qu'on ne connaît pas le relief à l'arrivée : exiger un
   * Y précis rend l'objectif inatteignable dès que le terrain monte ou descend, et
   * le bot s'épuise à chercher un chemin qui n'existe pas.
   */
  async explore(x: number, z: number, range = 4): Promise<TravelResult> {
    const description = `explorer vers ${Math.round(x)} ${Math.round(z)}`
    return this.travel(x, z, description, () => new goals.GoalNearXZ(x, z, range))
  }

  /**
   * Tronc commun des déplacements : bonds, approche finale, et compte rendu.
   *
   * N'échoue que sur interruption ou erreur d'appel. Un terrain infranchissable rend
   * un résultat `arrived: false` renseigné, pas une exception : c'est ce qui permet à
   * l'appelant de décider la suite au lieu de subir un échec opaque.
   */
  private async travel(
    x: number,
    z: number,
    description: string,
    finalGoal: () => goalTypes.Goal,
    targetY?: number,
  ): Promise<TravelResult> {
    const origin = this.bot.entity.position.clone()
    const report = (stoppedBy?: string): TravelResult => {
      const here = this.bot.entity.position
      return {
        arrived: stoppedBy === undefined,
        travelled: Number(origin.distanceTo(here).toFixed(1)),
        remaining: Number(Math.hypot(x - here.x, z - here.z).toFixed(1)),
        ...(stoppedBy === undefined ? {} : { stoppedBy }),
      }
    }

    const deadline = Date.now() + TRAVEL_BUDGET_MS + TUNNEL_BUDGET_MS

    try {
      await this.approachInHops(x, z, description)
      await this.navigate(finalGoal(), description)
      return report()
    } catch (error) {
      if (isPathInterrupted(error)) throw error

      // Tout échec du pathfinder déclenche le percement, y compris son « NoPath » :
      // l'absence de chemin est justement le signal le plus net qu'il faut creuser.
      // Ne réagir qu'à nos propres délais laissait passer ce cas, le plus fréquent
      // sur terrain très accidenté.
      await this.tunnelToward(x, z, targetY ?? this.bot.entity.position.y, deadline)
      try {
        await this.navigate(finalGoal(), description)
        return report()
      } catch (second) {
        if (isPathInterrupted(second)) throw second
        const reason = second instanceof Error ? second.message : String(second)
        return report(reason)
      }
    }
  }

  /**
   * Se rapproche de (x, z) par bonds de `HOP_DISTANCE`, jusqu'à être à portée d'un
   * objectif final unique. Chaque bond a son propre budget de temps, donc un aléa
   * local coûte un bond au lieu du trajet entier.
   */
  private async approachInHops(x: number, z: number, description: string): Promise<void> {
    const deadline = Date.now() + TRAVEL_BUDGET_MS
    let stalled = 0
    let detour = 0

    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const from = this.bot.entity.position
      const dx = x - from.x
      const dz = z - from.z
      if (Date.now() > deadline) {
        throw new ActionError(`Je n'arrive pas à ${description} — trajet trop long.`)
      }

      const remaining = Math.hypot(dx, dz)
      // Découper n'a d'intérêt que si le reste du trajet dépasse nettement un bond :
      // sinon on enchaîne un bond puis une approche d'un ou deux blocs, soit deux
      // navigations là où une suffit — et deux occasions de s'enliser.
      if (remaining <= MIN_TRIP_TO_SPLIT) return

      // Contournement latéral après un échec.
      //
      // Après un blocage le pathfinder recalcule **le même chemin** : rien n'a changé
      // dans le monde, donc l'A* rend la même réponse et le bot se coince à l'identique
      // — 80 réinitialisations pour 155 chemins trouvés en une campagne. Décaler le
      // point de passage perpendiculairement à la marche change réellement le problème
      // posé à l'A*, comme un humain qui contourne au lieu de repousser le même mur.
      const unitX = dx / remaining
      const unitZ = dz / remaining
      const sidestep = DETOUR_OFFSETS[detour % DETOUR_OFFSETS.length] ?? 0
      const projectedX = Math.round(from.x + unitX * HOP_DISTANCE - unitZ * sidestep)
      const projectedZ = Math.round(from.z + unitZ * HOP_DISTANCE + unitX * sidestep)

      // Viser un endroit où l'on peut réellement se tenir, pas une projection à
      // l'aveugle : celle-ci tombe régulièrement dans une colline ou au-dessus d'un
      // vide, et le bot s'épuise sur un point de passage inatteignable. Les cibles
      // validées de la sorte réussissent 3/3 là où les projections échouent.
      const waypoint = this.findStandableNear(projectedX, projectedZ)

      const before = this.bot.entity.position.clone()
      try {
        await this.navigate(
          waypoint
            ? new goals.GoalNear(waypoint.x, waypoint.y + 1, waypoint.z, 2)
            : new goals.GoalNearXZ(projectedX, projectedZ, 3),
          description,
        )
      } catch (error) {
        if (isPathInterrupted(error)) throw error
        // Un bond raté n'est pas un voyage perdu. Le bot a souvent parcouru une
        // partie du chemin avant de s'enliser ; replanifier depuis sa nouvelle
        // position lui donne un objectif différent, souvent contournant l'obstacle.
        // Abandonner ici condamnait tout trajet moyen dès le premier accroc.
      }

      // Seule l'absence répétée de progrès justifie de renoncer : un obstacle qui
      // résiste à deux bonds consécutifs résistera aux suivants.
      const progress = before.distanceTo(this.bot.entity.position)
      if (progress < HOP_MIN_PROGRESS) {
        stalled++
        // Le prochain bond visera plus à côté : c'est le seul moyen de sortir de la
        // boucle où l'A* propose indéfiniment le chemin qui vient d'échouer.
        detour++
      } else {
        stalled = 0
        detour = 0
      }

      if (stalled >= MAX_STALLED_HOPS) {
        throw new ActionError(`Je n'arrive pas à ${description} — je ne progresse plus.`)
      }
    }

    throw new ActionError(`Je n'arrive pas à ${description} — trop d'obstacles en chemin.`)
  }

  /**
   * Cherche un bloc sur lequel se tenir près de (x, z) : plein, surmonté de deux
   * blocs d'air. Élargit la recherche en spirale si la colline visée est pleine.
   */
  private findStandableNear(x: number, z: number): Vec3 | null {
    const around = this.bot.entity.position
    const offsets: readonly [number, number][] = [
      [0, 0], [2, 0], [-2, 0], [0, 2], [0, -2], [3, 3], [-3, 3], [3, -3], [-3, -3],
    ]

    for (const [dx, dz] of offsets) {
      for (let y = Math.round(around.y) + 8; y > Math.round(around.y) - 12; y--) {
        const floor = this.bot.blockAt(new Vec3Ctor(x + dx, y, z + dz))
        if (floor?.boundingBox !== 'block') continue
        const legs = this.bot.blockAt(new Vec3Ctor(x + dx, y + 1, z + dz))
        const head = this.bot.blockAt(new Vec3Ctor(x + dx, y + 2, z + dz))
        if (legs?.boundingBox === 'empty' && head?.boundingBox === 'empty') {
          return floor.position
        }
      }
    }
    return null
  }

  /**
   * Perce droit vers (x, z) : dégage la tête et les pieds, avance d'un pas, répète.
   *
   * Dernier recours, quand le pathfinder a renoncé. Volontairement primitif — pas de
   * recherche de chemin, juste une ligne droite — parce que c'est précisément quand
   * la recherche de chemin échoue qu'on en a besoin.
   */
  private async tunnelToward(x: number, z: number, y: number, deadline: number): Promise<void> {
    for (let step = 0; step < TUNNEL_MAX_STEPS; step++) {
      if (Date.now() > deadline) return

      const from = this.bot.entity.position
      const dx = x - from.x
      const dz = z - from.z
      const remaining = Math.hypot(dx, dz)
      if (remaining <= TUNNEL_ARRIVAL) return

      await this.bot.look(Math.atan2(-dx, -dz), 0, true)

      // Percer en escalier plutôt qu'à plat : une galerie horizontale amène le bot
      // sous sa cible sans jamais l'atteindre — mesuré 21 blocs parcourus sur 24,
      // bloqué dix mètres sous un sommet.
      const climbing = y - from.y > 1
      const ahead = from.offset(dx / remaining, 0, dz / remaining).floored()
      for (const dy of climbing ? [2, 1, 0] : [1, 0]) {
        const block = this.bot.blockAt(ahead.offset(0, dy, 0))
        if (!block || block.boundingBox !== 'block') continue
        if (TUNNEL_FORBIDDEN.has(block.name)) return
        if (!this.bot.canDigBlock(block)) return

        await this.bot.tool.equipForBlock(block, {}).catch(() => {})
        await this.bot.dig(block).catch(() => {})
      }

      this.bot.setControlState('forward', true)
      if (climbing) this.bot.setControlState('jump', true)
      await sleep(TUNNEL_STEP_MS)
      this.bot.setControlState('jump', false)
      this.bot.setControlState('forward', false)
      await sleep(150)
    }
  }

  /** Rejoint un joueur (ou un autre bot) à portée de vue. */
  async goToPlayer(username: string, range = 2): Promise<TravelResult> {
    const target = this.requirePlayerEntity(username)
    const { x, y, z } = target.position
    return this.travel(x, z, `rejoindre ${username}`, () => new goals.GoalNear(x, y, z, range))
  }

  /**
   * Suit un joueur en continu. Ne rend pas la main : le goal reste actif (dynamique)
   * jusqu'à `stop()`.
   */
  follow(username: string, range = 3): void {
    const target = this.requirePlayerEntity(username)
    this.bot.pathfinder.setGoal(new goals.GoalFollow(target, range), true)
  }

  /**
   * Mine jusqu'à `count` blocs du type demandé et ramasse le butin.
   *
   * Délégué à `mineflayer-collectblock`, qui gère l'approche, l'outil et la collecte.
   * On ne garde ici que ce qui nous est propre : ne pas creuser son propre sol, et
   * rendre un décompte vérifié dans le monde plutôt que déclaré.
   */
  async mine(
    blockName: string,
    count = 1,
    /**
     * Rayon de recherche des cibles.
     *
     * Le défaut ratisse large, ce qui convient à une commande manuelle. Une boucle
     * d'agent doit le resserrer : mesuré, chercher à 64 blocs fait partir le bot en
     * trek de quarante blocs, et c'est le trajet — le point faible connu — qui
     * consomme tout le budget du tour. Mieux vaut un refus immédiat « rien à
     * proximité », que le modèle convertit en déplacement explicite.
     */
    maxDistance = SEARCH_RADIUS,
  ): Promise<number> {
    const blockType = this.bot.registry.blocksByName[blockName]
    if (!blockType) {
      throw new ActionError(`Bloc inconnu : « ${blockName} »`)
    }

    const feet = Math.floor(this.bot.entity.position.y)

    const targets = this.bot
      .findBlocks({ matching: blockType.id, maxDistance, count: count * 8 })
      .filter((pos) => !this.wouldTrapBot(pos) && this.isExposed(pos))
      // Écarter ce qui est hors d'atteinte depuis le sol. `findBlocks` trie en
      // distance 3D, si bien qu'un tronc à cinq blocs de haut passe avant un tronc
      // au sol à sept blocs — et le bot, qui ne sait pas grimper, tournait autour
      // de l'arbre jusqu'à expiration du budget. Mesuré par `pnpm mc:mineprobe` :
      // les trois cibles les plus proches étaient à Δy +3, +4 et +5.
      .filter((pos) => pos.y - feet >= -MINE_REACH_DOWN && pos.y - feet <= MINE_REACH_UP)
      .slice(0, count)
      .map((pos) => this.bot.blockAt(pos))
      .filter((block): block is NonNullable<typeof block> => block !== null)

    if (targets.length === 0) {
      throw new ActionError(
        `Aucun bloc « ${blockName} » dégagé à ${maxDistance} blocs — ` +
          `soit il n'y en a pas ici, soit ils sont enfouis. Déplace-toi vers un endroit ` +
          `où il y en a, puis réessaie.`,
      )
    }

    const allBroken = () =>
      targets.every((block) => this.bot.blockAt(block.position)?.type !== blockType.id)

    // Le minage n'est fini que butin en poche. S'arrêter dès que les blocs ont
    // disparu coupait collectblock en pleine phase de ramassage : deux blocs cassés,
    // zéro objet récupéré.
    const nothingLeftToPickUp = () =>
      Object.values(this.bot.entities).every(
        (entity) =>
          entity.name !== 'item' ||
          entity.position.distanceTo(this.bot.entity.position) > DROP_PICKUP_RADIUS,
      )

    /**
     * `collect()` ne se résout pas toujours une fois le travail fait : mesuré à
     * 40 s d'attente pour deux blocs cassés en 5 s. On surveille donc l'état du
     * monde et on rend la main dès que les cibles ont disparu.
     */
    const finished = (async () => {
      const deadline = Date.now() + COLLECT_TIMEOUT_MS * count
      while (Date.now() < deadline) {
        await sleep(COLLECT_POLL_MS)
        if (allBroken() && nothingLeftToPickUp()) return
      }
      throw new ActionError('trop long')
    })()

    let cause = ''
    try {
      await Promise.race([
        // `ignoreNoPath` : viser au mieux plutôt que renoncer au premier bloc
        // inaccessible — un filon partiellement muré reste exploitable.
        this.bot.collectBlock.collect(targets, { ignoreNoPath: true }),
        finished,
      ])
    } catch (error) {
      if (isPathInterrupted(error)) throw error
      // Un échec partiel reste un résultat : on compte ce qui est tombé. Mais la
      // raison doit remonter telle quelle — un outil muet est inexploitable par un
      // modèle, qui ne peut ni corriger sa demande ni choisir autre chose.
      cause = error instanceof Error ? error.message : String(error)
    }

    // La tâche peut encore tourner si l'on a rendu la main sur l'état du monde.
    await this.bot.collectBlock.cancelTask().catch(() => {})

    // Les objets tombés hors du rayon de ramassage automatique restent au sol :
    // collectblock sait aussi les collecter, on lui repasse la main dessus.
    await this.collectNearbyDrops()

    const mined = targets.filter(
      (block) => this.bot.blockAt(block.position)?.type !== blockType.id,
    ).length

    if (mined === 0) {
      throw new ActionError(
        `Je n'ai pas réussi à casser de ${blockName}${cause ? ` : ${cause}` : ''}.`,
      )
    }
    return mined
  }

  /** Contenu de l'inventaire, regroupé par type de bloc ou d'objet. */
  inventory(): { name: string; count: number }[] {
    const totals = new Map<string, number>()
    for (const item of this.bot.inventory.items()) {
      totals.set(item.name, (totals.get(item.name) ?? 0) + item.count)
    }
    return [...totals].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count)
  }

  /**
   * Pose un bloc à des coordonnées absolues.
   *
   * Trois précautions que mineflayer ne prend pas : ne pas s'emmurer soi-même, ne
   * pas croire la promesse sur parole (comme pour `dig`, elle se résout aussi quand
   * rien n'a été posé), et se rapprocher seulement si c'est nécessaire — chaque
   * déplacement est une occasion de se coincer.
   */
  async place(
    blockName: string,
    x: number,
    y: number,
    z: number,
    /**
     * Autorise un déplacement pour se mettre à portée. Coupé pendant une
     * construction : un `goTo` par bloc, c'est trente occasions de se coincer et
     * un budget explosé. Mieux vaut bâtir ce qui est à portée et laisser
     * l'appelant se replacer.
     */
    allowTravel = true,
  ): Promise<boolean> {
    const target = new Vec3Ctor(Math.floor(x), Math.floor(y), Math.floor(z))
    const blockType = this.bot.registry.blocksByName[blockName]
    if (!blockType) throw new ActionError(`Bloc inconnu : « ${blockName} »`)

    const existing = this.bot.blockAt(target)
    if (existing && existing.type === blockType.id) return true
    if (existing && !REPLACEABLE.has(existing.name)) {
      throw new ActionError(
        `En ${target.x} ${target.y} ${target.z} il y a déjà ${existing.name} — il faut le miner d'abord.`,
      )
    }

    // Le centre du bloc visé, comparé aux pieds et à la tête du bot.
    const centre = target.offset(0.5, 0.5, 0.5)
    const feet = this.bot.entity.position
    if (centre.distanceTo(feet) < SELF_CLEARANCE || centre.distanceTo(feet.offset(0, 1, 0)) < SELF_CLEARANCE) {
      throw new ActionError(`Je suis moi-même en ${target.x} ${target.y} ${target.z} — je ne peux pas m'y murer.`)
    }

    if (!this.hasItem(blockName)) {
      // Dire ce qui manque ne suffit pas : mesuré, le modèle redemande alors un
      // autre bloc absent. Lui rappeler ce qu'il a le fait basculer du premier coup.
      throw new ActionError(`Je n'ai pas de ${blockName} en poche. ${this.describeInventory()}`)
    }

    if (centre.distanceTo(feet) > PLACE_REACH) {
      if (!allowTravel) {
        throw new ActionError(`${target.x} ${target.y} ${target.z} est hors de ma portée d'ici.`)
      }
      const trip = await this.goTo(target.x, target.y, target.z, Math.floor(PLACE_REACH))
      if (!trip.arrived) {
        throw new ActionError(
          `Je n'ai pas pu m'approcher de ${target.x} ${target.y} ${target.z} (${trip.stoppedBy ?? 'trajet interrompu'}).`,
        )
      }
    }

    // Une pose a besoin d'un bloc d'appui : on cherche un voisin plein, et la face
    // par laquelle l'atteindre. Sans appui, il n'y a rien contre quoi poser.
    const reference = this.findSupport(target)
    if (!reference) {
      throw new ActionError(
        `Rien contre quoi poser en ${target.x} ${target.y} ${target.z} — il faut un bloc adjacent.`,
      )
    }

    await this.equipBlock(blockName)

    // Viser d'abord, en forçant la rotation instantanée. `placeBlock` oriente
    // sinon le regard en douceur, ce qui coûte plusieurs ticks par bloc — sur une
    // enceinte de trente blocs, c'est la différence entre un tour et trois.
    await this.bot.lookAt(centre, true)

    // Sans `finally`, on fuirait un minuteur par bloc posé — soit des dizaines
    // par campement, qui maintiendraient le processus éveillé pour rien.
    const expiry = this.expireAt(Date.now() + PLACE_TIMEOUT_MS)
    try {
      await Promise.race([this.bot.placeBlock(reference.block, reference.face), expiry.signal])
    } catch (error) {
      if (isPathInterrupted(error)) throw error
      // On ne relaie pas encore l'échec : seule la vérification ci-dessous fait foi.
    } finally {
      expiry.stop()
    }

    await sleep(PLACE_SETTLE_MS)
    return this.bot.blockAt(target)?.type === blockType.id
  }

  /**
   * Bâtit l'enceinte d'un carré : quatre murs, une ouverture en guise de porte.
   *
   * Volontairement déterministe. Faire choisir chaque bloc par le modèle
   * coûterait une seconde et un appel par bloc, pour une décision qui n'en est
   * pas une — le modèle décide *quoi* bâtir et *où*, la primitive l'exécute.
   * C'est la même répartition que pour les déplacements.
   */
  async buildOutline(
    blockName: string,
    cx: number,
    cy: number,
    cz: number,
    size: number,
    height: number,
  ): Promise<BuildResult> {
    if (!Number.isInteger(size) || size < 3 || size > 9) {
      throw new ActionError('La taille doit être un entier entre 3 et 9.')
    }
    if (!Number.isInteger(height) || height < 1 || height > 4) {
      throw new ActionError('La hauteur doit être un entier entre 1 et 4.')
    }

    const half = Math.floor(size / 2)
    const [ox, oy, oz] = [Math.floor(cx), Math.floor(cy), Math.floor(cz)]
    const positions: Vec3[] = []

    for (let dy = 0; dy < height; dy += 1) {
      for (let dx = -half; dx <= half; dx += 1) {
        for (let dz = -half; dz <= half; dz += 1) {
          // Seul le pourtour : l'intérieur reste vide, c'est un abri, pas un bloc.
          if (Math.abs(dx) !== half && Math.abs(dz) !== half) continue
          // Une ouverture sur deux blocs de haut au milieu du mur nord, sinon le
          // bot se retrouve enfermé dans ce qu'il vient de bâtir.
          if (dz === -half && dx === 0 && dy < 2) continue
          positions.push(new Vec3Ctor(ox + dx, oy + dy, oz + dz))
        }
      }
    }

    return this.buildCells(blockName, positions, new Vec3Ctor(ox, oy, oz))
  }

  /**
   * Remplit un carré plein à un seul niveau : un sol, ou un toit.
   *
   * `buildOutline` ne fait que les murs. Un bâtiment digne de ce nom a aussi un
   * plancher et une couverture — sans quoi ce n'est qu'un enclos.
   */
  async buildSlab(
    blockName: string,
    cx: number,
    cy: number,
    cz: number,
    size: number,
  ): Promise<BuildResult> {
    if (!Number.isInteger(size) || size < 3 || size > 9) {
      throw new ActionError('La taille doit être un entier entre 3 et 9.')
    }

    const half = Math.floor(size / 2)
    const [ox, oy, oz] = [Math.floor(cx), Math.floor(cy), Math.floor(cz)]
    const positions: Vec3[] = []

    for (let dx = -half; dx <= half; dx += 1) {
      for (let dz = -half; dz <= half; dz += 1) {
        positions.push(new Vec3Ctor(ox + dx, oy, oz + dz))
      }
    }

    // Se placer au **niveau où le bot se tient**, jamais à celui de la dalle. Seul
    // le centre horizontal compte : un plancher se pose depuis le dessus, un toit
    // depuis l'intérieur, et la portée verticale (± 3 blocs) couvre les deux.
    //
    // Première version : on visait le niveau de la dalle. Pour un plancher en
    // y = 69 le bot devait donc rejoindre un point situé dans le sol — trajet
    // impossible, zéro bloc posé, et un compte rendu qui accusait les murs de
    // barrer le passage. Le commentaire disait déjà la bonne règle ; le code
    // faisait l'inverse.
    const standing = Math.round(this.bot.entity.position.y)
    return this.buildCells(blockName, positions, new Vec3Ctor(ox, standing, oz))
  }

  /**
   * Chiffre ce que coûte une maison, avant d'en poser le premier bloc.
   *
   * Pas de plancher : le sol en tient lieu. Une dalle au niveau du terrain se
   * heurtait systématiquement au sol existant — que `clearArea` refuse de creuser,
   * à raison, pour que le bot ne tombe pas dans son chantier. Supprimer le plancher
   * supprime la contradiction, et un abri posé sur la terre ferme reste un abri.
   */
  static houseBill(size: number, height: number): HouseBill {
    const perimeter = 4 * size - 4
    // Deux blocs retirés pour l'ouverture de la porte.
    const walls = perimeter * height - 2
    const roof = size * size
    return { walls, roof, total: walls + roof }
  }

  /**
   * Bâtit une maison entière en un appel : murs, toiture, et la porte si elle est
   * en poche.
   *
   * **Elle chiffre avant de commencer et refuse de poser quoi que ce soit tant que
   * l'inventaire ne couvre pas le total.** C'est tout l'objet de cette primitive.
   * Construire au fil de l'eau produisait des chantiers abandonnés : le bot posait
   * quinze blocs, tombait en panne de matériau, repartait en chercher, dérivait
   * vers un autre site, et rien n'était jamais fini. Un refus chiffré — « il te
   * manque 47 planches » — vaut mieux qu'un demi-mur.
   */
  async buildHouse(
    blockName: string,
    cx: number,
    cy: number,
    cz: number,
    size = 5,
    height = 2,
  ): Promise<HouseResult> {
    if (!Number.isInteger(size) || size < 3 || size > 9) {
      throw new ActionError('La taille doit être un entier entre 3 et 9.')
    }
    if (!Number.isInteger(height) || height < 2 || height > 4) {
      throw new ActionError('La hauteur des murs doit être un entier entre 2 et 4.')
    }

    const bill = BotActions.houseBill(size, height)
    const inStock = this.countItem(blockName)

    // Déduire ce qui est déjà debout. Sans ça, le devis réclame la maison entière
    // à chaque relance : mesuré, il exigeait 23 blocs alors que 12 étaient posés
    // et qu'il n'en manquait qu'une dizaine — le chantier se bloquait sur un
    // chiffre faux. Un devis doit chiffrer le reste à faire, pas le total initial.
    const standing = this.countStanding(blockName, cx, cy, cz, size, height)
    const stillNeeded = Math.max(bill.total - standing, 0)

    if (inStock < stillNeeded) {
      return {
        bill,
        missing: stillNeeded - inStock,
        wallsPlaced: 0,
        roofPlaced: 0,
        doorPlaced: false,
        finished: false,
        stoppedBy:
          `il reste ${stillNeeded} × ${blockName} à poser` +
          (standing > 0 ? ` (${standing} déjà debout sur ${bill.total})` : '') +
          ` et je n'en ai que ${inStock}. Récolte les ${stillNeeded - inStock} manquants d'abord — ` +
          `je ne pose rien tant que le compte n'y est pas.`,
      }
    }

    const half = Math.floor(size / 2)
    const [ox, oy, oz] = [Math.floor(cx), Math.floor(cy), Math.floor(cz)]
    // Les murs partent d'un bloc au-dessus du sol : le terrain sert de plancher.
    const base = oy + 1
    const roofLevel = base + height

    // Dégager le volume avant de bâtir, sinon chaque mur bute sur le relief —
    // mais en épargnant le matériau de construction, sous peine de démolir le
    // travail des appels précédents et de plafonner indéfiniment.
    await this.clearArea(ox, base, oz, size, height + 1, blockName).catch(() => undefined)

    const walls = await this.buildOutline(blockName, ox, base, oz, size, height)

    // Toiture des bords vers le centre : chaque tuile s'appuie sur la précédente,
    // alors qu'en partant du milieu la première n'a rien contre quoi se poser.
    const roofCells: Vec3[] = []
    for (let dx = -half; dx <= half; dx += 1) {
      for (let dz = -half; dz <= half; dz += 1) {
        roofCells.push(new Vec3Ctor(ox + dx, roofLevel, oz + dz))
      }
    }
    roofCells.sort(
      (a, b) =>
        Math.max(Math.abs(b.x - ox), Math.abs(b.z - oz)) -
        Math.max(Math.abs(a.x - ox), Math.abs(a.z - oz)),
    )
    const roof = await this.buildCells(blockName, roofCells, new Vec3Ctor(ox, base, oz), 'given')

    // La porte va dans l'ouverture que `buildOutline` a laissée, côté nord.
    let doorPlaced = false
    const door = this.bot.inventory.items().find((item) => item.name.endsWith('_door'))
    if (door) {
      doorPlaced = await this.place(door.name, ox, base, oz - half).catch(() => false)
    }

    const finished = walls.placed + walls.alreadyThere >= bill.walls && roof.placed + roof.alreadyThere >= bill.roof

    return {
      bill,
      missing: 0,
      wallsPlaced: walls.placed,
      roofPlaced: roof.placed,
      doorPlaced,
      finished,
      ...(walls.stoppedBy ?? roof.stoppedBy
        ? { stoppedBy: walls.stoppedBy ?? roof.stoppedBy }
        : {}),
    }
  }

  /**
   * Noyau commun de toute construction : approche, ordre de pose, bornes.
   *
   * Extrait quand `buildSlab` est apparu — deux usages réels, donc l'abstraction
   * se justifie. Tout ce qui a été appris à la dure vit ici : se placer au centre
   * une fois plutôt qu'un trajet par bloc, poser du plus proche au plus loin, et
   * rendre un compte rendu qui distingue « plus de matériau », « hors de portée »
   * et « budget écoulé ».
   */
  private async buildCells(
    blockName: string,
    positions: Vec3[],
    centre: Vec3,
    /**
     * `nearest` pose du plus proche au plus loin — le défaut, qui maximise ce qui
     * se fait à portée. `given` respecte l'ordre reçu, indispensable pour un toit :
     * chaque tuile a besoin d'un appui, donc il faut partir des murs et progresser
     * vers le centre, sans quoi la première pose n'a rien contre quoi s'accrocher.
     */
    order: 'nearest' | 'given' = 'nearest',
  ): Promise<BuildResult> {
    // Seul le centre **horizontal** sert à se placer. La hauteur reçue est celle
    // de l'ouvrage — base des murs, niveau d'une dalle — jamais un endroit où l'on
    // peut se tenir : viser `centre.y` demandait au bot de rejoindre un point situé
    // un bloc au-dessus du sol, ou dans le sol. Corrigé une première fois dans
    // `buildSlab` seulement ; le même défaut est réapparu par le chemin partagé,
    // d'où la correction ici, à l'endroit unique où tout le monde passe.
    const [ox, oz] = [centre.x, centre.z]
    const oy = Math.round(this.bot.entity.position.y)

    // Se placer au centre d'abord : de là, tout le pourtour d'un carré de 5 est à
    // moins de trois blocs, donc à portée. Depuis un coin, le mur opposé ne l'est
    // pas — observé en jeu, le bot relançait indéfiniment en laissant les cinq
    // mêmes blocs « hors de portée » parce qu'il ne se déplaçait jamais. Un seul
    // trajet court ici vaut mieux qu'un par bloc, et mieux qu'aucun.
    if (this.bot.entity.position.distanceTo(centre) > 1.5) {
      const trip = await this.goTo(ox, oy, oz, 1)
      if (!trip.arrived) {
        // Renoncer franchement plutôt que poser trois blocs depuis dehors.
        //
        // Observé en jeu : à mi-parcours, les murs déjà debout enferment le bot à
        // l'extérieur et l'ouverture se trouve de l'autre côté. Il posait alors
        // zéro bloc en signalant six « hors de portée », compte rendu dont le
        // modèle ne pouvait rien tirer — il relançait à l'identique. Nommer
        // l'obstacle lui laisse au moins le choix de contourner ou de percer.
        return {
          placed: 0,
          requested: positions.length,
          alreadyThere: 0,
          outOfReach: positions.length,
          outOfMaterial: false,
          stoppedBy:
            `je n'arrive pas à rejoindre le centre ${ox} ${oy} ${oz} ` +
            `(${trip.stoppedBy ?? 'trajet interrompu'}) — les murs déjà posés me barrent ` +
            `peut-être le passage. Fais le tour jusqu'à l'ouverture, ou mine un bloc du mur.`,
        }
      }
    }

    // Du plus proche au plus loin : à budget épuisé ou à portée limitée, ce qui
    // est bâti l'est autour du bot plutôt qu'éparpillé.
    if (order === 'nearest') {
      const feet = this.bot.entity.position
      positions.sort((a, b) => a.distanceTo(feet) - b.distanceTo(feet))
    }

    const deadline = Date.now() + BUILD_BUDGET_MS
    let placed = 0
    let alreadyThere = 0
    let outOfReach = 0
    let stoppedBy: string | undefined

    for (const position of positions) {
      if (!this.hasItem(blockName)) {
        return {
          placed,
          requested: positions.length,
          alreadyThere,
          outOfReach,
          outOfMaterial: true,
          stoppedBy: `plus de ${blockName}. ${this.describeInventory()}`,
        }
      }
      if (Date.now() > deadline) {
        return {
          placed,
          requested: positions.length,
          alreadyThere,
          outOfReach,
          outOfMaterial: false,
          stoppedBy: 'budget de temps atteint — relance pour poursuivre, le déjà-bâti est conservé',
        }
      }
      try {
        const before = this.bot.blockAt(position)
        const wasThere = before?.name === blockName
        // Pas de trajet par bloc : hors de portée, on saute et on le signale.
        const ok = await this.place(blockName, position.x, position.y, position.z, false)
        if (wasThere) alreadyThere += 1
        else if (ok) placed += 1
      } catch (error) {
        if (isPathInterrupted(error)) throw error
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes('hors de ma portée')) {
          outOfReach += 1
          continue
        }
        // Un mur troué reste un mur : on note la cause et on continue le tour.
        stoppedBy ??= message
      }
    }

    return {
      placed,
      requested: positions.length,
      alreadyThere,
      outOfReach,
      outOfMaterial: false,
      ...(stoppedBy ? { stoppedBy } : {}),
    }
  }

  /**
   * Fabrique un objet, comme un joueur ouvrirait sa grille d'artisanat.
   *
   * C'est le geste qui manquait le plus : une bûche donne **quatre** planches, donc
   * fabriquer multiplie par quatre ce qu'on peut bâtir avec le même minage. Sans ça
   * le bot passe son temps à abattre des arbres et bâtit en terre faute de mieux.
   *
   * Les recettes 2×2 se font à la main ; les 3×3 exigent un établi à portée, qu'on
   * cherche automatiquement plutôt que d'en faire une contrainte de plus pour le modèle.
   */
  async craft(itemName: string, count = 1): Promise<number> {
    const itemType = this.bot.registry.itemsByName[itemName]
    if (!itemType) throw new ActionError(`Objet inconnu : « ${itemName} »`)

    const before = this.countItem(itemName)

    let recipes = this.bot.recipesFor(itemType.id, null, 1, null)
    let table: ReturnType<Bot['findBlock']> = null

    if (recipes.length === 0) {
      const tableType = this.bot.registry.blocksByName['crafting_table']
      table = tableType
        ? this.bot.findBlock({ matching: tableType.id, maxDistance: PLACE_REACH + 1 })
        : null
      if (table) recipes = this.bot.recipesFor(itemType.id, null, 1, table)
    }

    const recipe = recipes[0]
    if (!recipe) {
      // Distinguer « il me manque des ingrédients » de « il me faut un établi » :
      // `recipesFor` tient compte de l'inventaire, `recipesAll` non. Sans cette
      // distinction le refus évoquait toujours l'établi, et le modèle partait en
      // chercher un alors qu'il lui manquait simplement du bois — deux tours perdus
      // à chaque fois. Un message qui nomme la mauvaise cause est pire que muet.
      const existsByHand = this.bot.recipesAll(itemType.id, null, null).length > 0
      const reason = existsByHand
        ? "il me manque les ingrédients"
        : "cette recette demande un établi à portée, et je n'en ai pas"
      throw new ActionError(
        `Je ne peux pas fabriquer ${itemName} : ${reason}. ${this.describeInventory()}`,
      )
    }

    // `count` est ici un **nombre d'objets voulus**, pas un nombre d'opérations
    // d'artisanat — c'est ainsi qu'un joueur y pense, et le modèle aussi : il
    // demande « 24 planches », pas « 6 fois la recette ». Une opération rend
    // souvent plusieurs objets (4 planches par bûche), d'où la conversion.
    const perOperation = recipe.result?.count ?? 1
    const operations = Math.max(1, Math.ceil(count / perOperation))

    const expiry = this.expireAt(Date.now() + CRAFT_TIMEOUT_MS)
    try {
      await Promise.race([this.bot.craft(recipe, operations, table ?? undefined), expiry.signal])
    } catch (error) {
      if (isPathInterrupted(error)) throw error
      // Comme pour `dig`, seul l'inventaire après coup fait foi.
    } finally {
      expiry.stop()
    }

    const gained = this.countItem(itemName) - before
    if (gained <= 0) {
      throw new ActionError(`Je n'ai rien réussi à fabriquer. ${this.describeInventory()}`)
    }
    return gained
  }

  /**
   * Blocs du bon matériau déjà en place aux emplacements de la maison.
   *
   * Compte les mêmes cases que `buildHouse` bâtira — pourtour sur `height`
   * niveaux, moins l'ouverture, plus la toiture — pour que le devis porte sur le
   * reste à faire et non sur le total.
   */
  private countStanding(
    blockName: string,
    cx: number,
    cy: number,
    cz: number,
    size: number,
    height: number,
  ): number {
    const half = Math.floor(size / 2)
    const [ox, oy, oz] = [Math.floor(cx), Math.floor(cy), Math.floor(cz)]
    const base = oy + 1
    let standing = 0

    for (let dy = 0; dy < height; dy += 1) {
      for (let dx = -half; dx <= half; dx += 1) {
        for (let dz = -half; dz <= half; dz += 1) {
          if (Math.abs(dx) !== half && Math.abs(dz) !== half) continue
          if (dz === -half && dx === 0 && dy < 2) continue
          if (this.bot.blockAt(new Vec3Ctor(ox + dx, base + dy, oz + dz))?.name === blockName) {
            standing += 1
          }
        }
      }
    }

    const roofLevel = base + height
    for (let dx = -half; dx <= half; dx += 1) {
      for (let dz = -half; dz <= half; dz += 1) {
        if (this.bot.blockAt(new Vec3Ctor(ox + dx, roofLevel, oz + dz))?.name === blockName) {
          standing += 1
        }
      }
    }

    return standing
  }

  private countItem(name: string): number {
    return this.bot.inventory
      .items()
      .filter((item) => item.name === name)
      .reduce((total, item) => total + item.count, 0)
  }

  /**
   * Dégage un volume : tout ce qui dépasse dans l'emprise est cassé et ramassé.
   *
   * Le geste qui manquait. Un joueur aplanit avant de bâtir ; le bot, lui, posait
   * ses murs dans le relief et se heurtait à « il y a déjà dirt » ou « je ne peux
   * pas m'y murer » — deux symptômes du même oubli. Dégager d'abord supprime les
   * deux, et rend le terrain habitable au sens propre.
   *
   * Le sol sous les pieds n'est jamais touché : le bot tomberait dans son chantier.
   */
  async clearArea(
    cx: number,
    cy: number,
    cz: number,
    size: number,
    height: number,
    /**
     * Matériau à épargner.
     *
     * Sans lui, `buildHouse` se sabotait : il déblayait le volume des murs avant
     * de bâtir, donc démolissait à chaque appel les blocs du passage précédent.
     * Résultat mesuré, deux fois de suite à l'identique : 11 murs posés, 0 toit,
     * et un chantier qui n'avançait jamais. Déblayer ne doit pas défaire.
     */
    except?: string,
  ): Promise<BuildResult> {
    if (!Number.isInteger(size) || size < 3 || size > 9) {
      throw new ActionError('La taille doit être un entier entre 3 et 9.')
    }
    if (!Number.isInteger(height) || height < 1 || height > 4) {
      throw new ActionError('La hauteur doit être un entier entre 1 et 4.')
    }

    const half = Math.floor(size / 2)
    const [ox, oy, oz] = [Math.floor(cx), Math.floor(cy), Math.floor(cz)]

    const centre = new Vec3Ctor(ox, oy, oz)
    if (this.bot.entity.position.distanceTo(centre) > 1.5) {
      await this.goTo(ox, oy, oz, 1).catch(() => undefined)
    }

    const targets: Vec3[] = []
    for (let dy = 0; dy < height; dy += 1) {
      for (let dx = -half; dx <= half; dx += 1) {
        for (let dz = -half; dz <= half; dz += 1) {
          targets.push(new Vec3Ctor(ox + dx, oy + dy, oz + dz))
        }
      }
    }

    const feet = this.bot.entity.position
    targets.sort((a, b) => a.distanceTo(feet) - b.distanceTo(feet))

    const deadline = Date.now() + BUILD_BUDGET_MS
    let cleared = 0
    let outOfReach = 0
    let stoppedBy: string | undefined

    for (const position of targets) {
      if (Date.now() > deadline) {
        stoppedBy = 'budget de temps atteint — relance pour poursuivre le déblaiement'
        break
      }

      const block = this.bot.blockAt(position)
      if (!block || REPLACEABLE.has(block.name)) continue
      // Ne pas défaire ce qu'on est en train de bâtir.
      if (except !== undefined && block.name === except) continue
      // Un bloc incassable arrête `dig` indéfiniment (bogue amont connu).
      if (block.hardness === null) continue

      const blockCentre = position.offset(0.5, 0.5, 0.5)
      if (blockCentre.distanceTo(this.bot.entity.position) > PLACE_REACH) {
        outOfReach += 1
        continue
      }
      // Ne jamais creuser sous soi : le bot tomberait dans son propre chantier.
      if (position.equals(this.bot.entity.position.floored().offset(0, -1, 0))) continue

      try {
        await this.bot.tool.equipForBlock(block, {})
        await Promise.race([this.bot.dig(block), this.expireAfterMs(DIG_TIMEOUT_MS)])
        // `dig` se résout aussi quand elle est interrompue : seul le monde fait foi.
        if (this.bot.blockAt(position)?.name !== block.name) cleared += 1
      } catch (error) {
        if (isPathInterrupted(error)) throw error
        stoppedBy ??= error instanceof Error ? error.message : String(error)
      }
    }

    await this.collectNearbyDrops()

    return {
      placed: cleared,
      requested: targets.length,
      alreadyThere: 0,
      outOfReach,
      outOfMaterial: false,
      ...(stoppedBy ? { stoppedBy } : {}),
    }
  }

  /** Rejet après un délai, sans le `stop()` que `expireAt` n'expose pas ici. */
  private expireAfterMs(ms: number): Promise<never> {
    return new Promise((_, reject) => {
      setTimeout(() => reject(new ActionError('trop long')), ms).unref()
    })
  }

  private hasItem(name: string): boolean {
    return this.bot.inventory.items().some((item) => item.name === name)
  }

  /** Phrase toute faite, destinée à être renvoyée au modèle avec l'échec. */
  private describeInventory(): string {
    const carried = this.inventory()
    if (carried.length === 0) return 'Je n’ai rien en poche : il faut miner d’abord.'
    return `J’ai : ${carried.map((item) => `${item.name} ×${item.count}`).join(', ')}.`
  }

  private async equipBlock(name: string): Promise<void> {
    const held = this.bot.heldItem
    if (held?.name === name) return
    const item = this.bot.inventory.items().find((candidate) => candidate.name === name)
    if (!item) throw new ActionError(`Je n'ai pas de ${name} en poche.`)
    await this.bot.equip(item, 'hand')
  }

  /** Voisin plein sur lequel appuyer la pose, et la face à viser. */
  private findSupport(target: Vec3): { block: NonNullable<ReturnType<Bot['blockAt']>>; face: Vec3 } | undefined {
    // Le sol d'abord : c'est l'appui le plus fiable et le plus naturel.
    const faces = [
      new Vec3Ctor(0, -1, 0),
      new Vec3Ctor(1, 0, 0),
      new Vec3Ctor(-1, 0, 0),
      new Vec3Ctor(0, 0, 1),
      new Vec3Ctor(0, 0, -1),
      new Vec3Ctor(0, 1, 0),
    ]
    for (const face of faces) {
      const neighbour = this.bot.blockAt(target.plus(face))
      if (!neighbour || neighbour.boundingBox !== 'block') continue
      // La face pointe du bloc d'appui vers la cible, soit l'inverse du décalage.
      return { block: neighbour, face: face.scaled(-1) }
    }
    return undefined
  }

  /** Interrompt tout déplacement en cours et annule le goal actif. */
  stop(): void {
    // L'ordre compte. `pathfinder.stop()` n'arrête rien : il arme un drapeau que
    // le prochain `resetPath()` consomme. Appelé après `setGoal(null)`, le drapeau
    // reste donc armé et fait échouer le `goto()` *suivant* au lieu du courant.
    void this.bot.collectBlock.cancelTask()
    this.bot.pathfinder.stop()
    this.bot.pathfinder.setGoal(null)
  }

  /**
   * Rejoint un objectif de déplacement, avec une borne de temps.
   *
   * `Promise.race` s'abonne déjà au trajet : si le délai gagne, le rejet ultérieur
   * du trajet est ignoré plutôt que remonté en rejet non capturé.
   */
  private async navigate(goal: goalTypes.Goal, description: string): Promise<void> {
    const deadline = Date.now() + NAVIGATION_TIMEOUT_MS

    for (let attempt = 0; ; attempt++) {
      const watcher = this.watchForWedge()
      const expiry = this.expireAt(deadline)

      try {
        await Promise.race([this.bot.pathfinder.goto(goal), watcher.signal, expiry.signal])
        return
      } catch (error) {
        const enlisé = error instanceof Wedged
        if (enlisé && attempt < MAX_UNWEDGE_ATTEMPTS && Date.now() < deadline) {
          await this.unwedge(goal)
          continue
        }
        if (enlisé || error instanceof NavigationTimeout) {
          this.stop()
          throw new ActionError(`Je n'arrive pas à ${description} — je dois être coincé.`)
        }
        throw error
      } finally {
        watcher.stop()
        expiry.stop()
      }
    }
  }

  /** Surveille l'immobilité. Le signal rejette dès que le bot est jugé enlisé. */
  private watchForWedge(): { signal: Promise<never>; stop: () => void } {
    let previous = this.bot.entity.position.clone()
    let motionless = 0
    let timer: ReturnType<typeof setInterval>

    const signal = new Promise<never>((_, reject) => {
      timer = setInterval(() => {
        const current = this.bot.entity.position
        motionless = current.distanceTo(previous) < WEDGE_MIN_MOVE ? motionless + 1 : 0
        previous = current.clone()
        if (motionless >= WEDGE_SAMPLES) reject(new Wedged())
      }, WEDGE_SAMPLE_MS)
    })

    return { signal, stop: () => clearInterval(timer) }
  }

  private expireAt(deadline: number): { signal: Promise<never>; stop: () => void } {
    let timer: ReturnType<typeof setTimeout>
    const signal = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new NavigationTimeout()), Math.max(0, deadline - Date.now()))
    })
    return { signal, stop: () => clearTimeout(timer) }
  }

  /**
   * Tente de resynchroniser la physique par un saut.
   *
   * Une fois `onGround` bloqué à faux, rien ne le remet à vrai : la détection du sol
   * se fait sur une collision vers le bas, et un bot immobile n'en produit aucune.
   * Sauter redonne une vitesse verticale, et l'atterrissage rétablit le contact.
   */
  private async unwedge(goal: goalTypes.Goal): Promise<void> {
    this.stop()
    this.bot.clearControlStates()

    // Se tourner vers l'objectif : sans cap, on sauterait dans une direction au
    // hasard, souvent celle du mur qui bloque déjà.
    const heading = goal as Partial<{ x: number; z: number }>
    if (typeof heading.x === 'number' && typeof heading.z === 'number') {
      const from = this.bot.entity.position
      await this.bot.look(Math.atan2(-(heading.x - from.x), -(heading.z - from.z)), 0, true)
    }

    // Sauter **en avançant** : c'est ce qui franchit une marche. Sauter sur place,
    // ce que faisait la version précédente, ne débloque rien.
    this.bot.setControlState('forward', true)
    this.bot.setControlState('jump', true)
    await sleep(UNWEDGE_HOP_MS)
    this.bot.setControlState('jump', false)
    await sleep(UNWEDGE_HOP_MS)
    this.bot.clearControlStates()
  }


  /**
   * Vrai si le bot dispose d'assez de dégagement vertical pour se mouvoir.
   *
   * Ce n'est pas « voir le ciel » : être sous une canopée ou un surplomb ne gêne pas.
   * Ce qui l'immobilise, c'est un plafond à portée immédiate — cas vécu, enfermé sous
   * deux blocs de terre après avoir miné son propre sol.
   */
  hasSkyAccess(): boolean {
    return this.ceilingHeight() > ENCLOSED_HEADROOM
  }

  /** Distance en blocs jusqu'au premier bloc plein au-dessus de la tête. */
  private ceilingHeight(): number {
    const from = this.bot.entity.position.floored()
    for (let dy = 2; dy <= ESCAPE_MAX_DEPTH; dy++) {
      if (this.bot.blockAt(from.offset(0, dy, 0))?.boundingBox === 'block') return dy
    }
    return ESCAPE_MAX_DEPTH + 1
  }

  /**
   * Creuse vers le haut jusqu'à retrouver du dégagement. Retourne les blocs percés.
   *
   * Un bot enterré est inerte : plus aucun chemin ne mène nulle part, et toute mesure
   * faite sur lui ne veut rien dire.
   */
  async escapeIfTrapped(): Promise<number> {
    let dug = 0
    while (!this.hasSkyAccess() && dug < ESCAPE_MAX_DEPTH) {
      const ceiling = this.ceilingHeight()
      const above = this.bot.blockAt(this.bot.entity.position.offset(0, ceiling, 0))
      if (!above || above.boundingBox !== 'block') break
      if (!this.bot.canDigBlock(above)) {
        throw new ActionError(`Je suis coincé sous du ${above.name} hors de portée.`)
      }

      await this.bot.tool.equipForBlock(above, {})
      await this.bot.dig(above)
      dug++

      // Sauter dans le trou fraîchement percé, sinon le suivant est hors de portée.
      this.bot.setControlState('jump', true)
      await sleep(450)
      this.bot.setControlState('jump', false)
      await sleep(350)
    }
    return dug
  }

  /** Ramasse les objets au sol à portée, sans faire échouer l'action en cas d'échec. */
  private async collectNearbyDrops(): Promise<void> {
    const drops = Object.values(this.bot.entities).filter(
      (entity) =>
        entity.name === 'item' &&
        entity.position.distanceTo(this.bot.entity.position) <= DROP_PICKUP_RADIUS,
    )
    if (drops.length === 0) return

    try {
      await Promise.race([
        this.bot.collectBlock.collect(drops, { ignoreNoPath: true }),
        // Bien plus court que le budget de minage : ce ramassage s'AJOUTE à lui,
        // et la somme doit rester sous la borne de tour du cerveau. À 15 s, un
        // `mine` de 4 blocs totalisait exactement 75 s et se faisait couper par le
        // tour, avec un message générique au lieu du sien.
        sleep(DROP_PICKUP_TIMEOUT_MS),
      ])
    } catch (error) {
      if (isPathInterrupted(error)) throw error
      // Du butin laissé au sol n'invalide pas le minage.
    }
  }

  /**
   * Vrai si au moins une face du bloc donne sur du vide.
   *
   * Un bloc entièrement entouré de matière est inatteignable : le pathfinder rend
   * « No path to the goal! » et l'action échoue sans que le modèle comprenne
   * pourquoi. Sur un monde plat, toute la terre est ainsi sous l'herbe.
   */
  private isExposed(pos: Vec3): boolean {
    const faces: readonly [number, number, number][] = [
      [0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
    ]
    return faces.some(([dx, dy, dz]) => {
      const neighbour = this.bot.blockAt(pos.offset(dx, dy, dz))
      return neighbour != null && neighbour.boundingBox === 'empty'
    })
  }

  /**
   * Vrai si creuser ce bloc reviendrait à se saborder.
   *
   * Le bot s'est déjà enterré tout seul : à force de miner l'herbe autour de lui, il
   * a creusé son propre sol et fini dans une poche souterraine, incapable d'en sortir
   * et faussant toutes les mesures. On ne touche donc ni au bloc qui le porte, ni à
   * celui qu'il occupe.
   */
  private wouldTrapBot(pos: Vec3): boolean {
    const feet = this.bot.entity.position.floored()
    const isAt = (dy: number) => pos.x === feet.x && pos.z === feet.z && pos.y === feet.y + dy
    return isAt(-1) || isAt(0)
  }


  private requirePlayerEntity(username: string) {
    const entity = this.bot.players[username]?.entity
    if (!entity) {
      throw new ActionError(`Je ne vois pas ${username} d'ici.`)
    }
    return entity
  }
}
