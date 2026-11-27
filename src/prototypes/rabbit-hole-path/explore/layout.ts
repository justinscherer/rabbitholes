/**
 * Placement for the rabbit-hole map. The reader's current article sits at the
 * centre; the other steps of the rabbit hole ring it, the links it blooms ring
 * those, and anything opened later blooms around where it was opened. Positions are worked out separately for each zoom level, in
 * screen px, from the real size of what's drawn at that level — the card, the
 * compact card, or the dot and its label — so nothing overlaps at any level,
 * labels included. Rings are ellipses shaped like the frame (wide on desktop,
 * tall on a phone).
 */

export type Zoom = 0 | -1 | -2
export const ZOOMS: Zoom[] = [0, -1, -2]

/** Roughly how much each zoom level shrinks the map (for keeping a panned view). */
export const ZOOM_SCALES = [1, 0.55, 0.3] as const

export interface Point {
  x: number
  y: number
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** What a node takes up, relative to its point (where edges meet it). */
export interface Box {
  w: number
  h: number
  /** Offset of the box's top from the point; the box is centred horizontally. */
  top: number
}

/* Sizes — these match the CSS in ExploreGraph.vue. */
export const CARD_DOT = 14
export const CURRENT_RING = 5
export const THUMB_DOT = 12
/** Gap between a dot and its label. */
export const LABEL_GAP = 4
/** Label box: max width (padding included), line height, padding. */
export const LABEL_MAX_W = 110
const LABEL_LINE = 14
const LABEL_PAD_X = 8
const LABEL_PAD_Y = 4

/** Width of `text` at the label font. */
export type Measure = (text: string) => number

/** A label under a dot: one line, or two when it has to wrap (then clamped). */
export function labelBox(text: string, measure: Measure): { w: number; h: number } {
  const textW = measure(text) + 2
  const lines = textW > LABEL_MAX_W - LABEL_PAD_X ? 2 : 1
  return { w: Math.min(textW + LABEL_PAD_X, LABEL_MAX_W), h: lines * LABEL_LINE + LABEL_PAD_Y }
}

/** A step of the rabbit hole: full card, compact card, or dot with its title under it. */
export function cardBox(z: Zoom, title: string, current: boolean, measure: Measure): Box {
  if (z === 0) return { w: 277, h: 330, top: -165 }
  if (z === -1) return { w: 130, h: 124, top: -62 }
  const ring = current ? CURRENT_RING : 0
  const dot = CARD_DOT + ring * 2
  const label = labelBox(title, measure)
  return { w: Math.max(dot, label.w), h: dot + LABEL_GAP + label.h, top: -dot / 2 }
}

/** A bloomed link: thumbnail with caption, dot with its title under it, or a bare dot. */
export function thumbBox(z: Zoom, title: string, measure: Measure): Box {
  if (z === 0) return { w: 100, h: 134, top: -67 }
  if (z === -2) return { w: THUMB_DOT, h: THUMB_DOT, top: -THUMB_DOT / 2 }
  const label = labelBox(title, measure)
  return {
    w: Math.max(THUMB_DOT, label.w),
    h: THUMB_DOT + LABEL_GAP + label.h,
    top: -THUMB_DOT / 2,
  }
}

const rectAt = (p: Point, b: Box): Rect => ({ x: p.x - b.w / 2, y: p.y + b.top, w: b.w, h: b.h })

const overlaps = (a: Rect, b: Rect, pad: number) =>
  !(
    a.x + a.w + pad <= b.x ||
    b.x + b.w + pad <= a.x ||
    a.y + a.h + pad <= b.y ||
    b.y + b.h + pad <= a.y
  )

/** A node and the box it takes up at the zoom being laid out. */
export interface Item {
  id: string
  box: Box
}

/** What happened in the graph, in order: replaying it gives every node a place. */
export type LayoutEvent =
  /** A card's links bloomed around it. */
  | { type: 'bloom'; card: string; items: Item[] }
  /** A bloomed thumbnail was opened into a card (`from`: the card it bloomed from). */
  | { type: 'expand'; id: string; from: string; box: Box }

export interface GraphLayout {
  points: Map<string, Point>
  /** Half the width and height it needs around (0, 0). */
  extent: Point
}

const GAP = 10

/**
 * Lay the graph out at one zoom level. The centre card sits at (0, 0) and the
 * other steps ring it; then each event is replayed in the order it happened.
 * A bloom rings its card — the centre's all the way round, outside everything
 * placed so far; any other card's fans out on the side facing away from the
 * centre. An opened thumbnail becomes a card at the nearest free spot past it.
 * Nothing placed ever moves when something later is added, and nothing
 * overlaps (labels included).
 */
export function layoutGraph(
  centre: Item,
  ring: Item[],
  events: LayoutEvent[],
  aspect: number,
): GraphLayout {
  const a = Math.min(1.7, Math.max(0.6, aspect))
  const ax = Math.sqrt(a)
  const ay = 1 / ax
  const points = new Map<string, Point>()
  const rects = new Map<string, Rect>()
  const put = (id: string, p: Point, box: Box) => {
    points.set(id, p)
    rects.set(id, rectAt(p, box))
  }
  const free = (r: Rect) => ![...rects.values()].some((o) => overlaps(r, o, GAP))
  /** Distance of a rect's furthest corner from `c`, measured on the ellipse. */
  const reach = (c: Point, r: Rect) =>
    Math.max(
      ...[
        [r.x, r.y],
        [r.x + r.w, r.y],
        [r.x, r.y + r.h],
        [r.x + r.w, r.y + r.h],
      ].map(([x, y]) => Math.hypot((x - c.x) / ax, (y - c.y) / ay)),
    )
  const half = (b: Box) => Math.max(b.w, b.h) / 2

  /**
   * Items evenly spread over an arc around `c`, starting just clear of
   * `inner`; one that would touch anything slides a little along the arc,
   * then further out, until it's clear.
   */
  const placeRing = (c: Point, items: Item[], from: number, span: number, inner: number) => {
    const n = items.length
    if (!n) return
    const around = items.reduce((sum, it) => sum + Math.max(it.box.w, it.box.h) + GAP, 0) / span
    const base = Math.max(inner + Math.max(...items.map((it) => half(it.box))) + GAP, around)
    const step = span / n
    const full = span >= 2 * Math.PI - 0.01
    items.forEach((it, i) => {
      const angle = from + (full ? i : i + 0.5) * step
      for (let out = 0; out < 400; out++) {
        const r = base + out * 8
        for (const nudge of [0, 1, -1, 2, -2, 3, -3]) {
          const t = angle + (nudge * step) / 8
          const p = { x: c.x + r * ax * Math.cos(t), y: c.y + r * ay * Math.sin(t) }
          if (free(rectAt(p, it.box))) return put(it.id, p, it.box)
        }
      }
      put(
        it.id,
        { x: c.x + base * ax * Math.cos(angle), y: c.y + base * ay * Math.sin(angle) },
        it.box,
      )
    })
  }

  const origin = { x: 0, y: 0 }
  put(centre.id, origin, centre.box)
  // Where the reader came from starts on the left.
  placeRing(origin, ring, Math.PI, 2 * Math.PI, reach(origin, rects.get(centre.id)!))

  for (const ev of events) {
    if (ev.type === 'bloom') {
      const c = points.get(ev.card)
      if (!c) continue
      if (ev.card === centre.id) {
        // Around the centre: outside everything, starting at the top.
        const inner = Math.max(...[...rects.values()].map((r) => reach(origin, r)))
        placeRing(c, ev.items, -Math.PI / 2, 2 * Math.PI, inner)
      } else {
        const away = Math.atan2(c.y, c.x)
        const span = (4 * Math.PI) / 3
        placeRing(c, ev.items, away - span / 2, span, reach(c, rects.get(ev.card)!))
      }
    } else {
      const at = points.get(ev.id)
      if (!at) continue
      rects.delete(ev.id)
      const parent = points.get(ev.from) ?? origin
      const dist = Math.hypot(at.x - parent.x, at.y - parent.y) || 1
      const dir = { x: (at.x - parent.x) / dist, y: (at.y - parent.y) / dist }
      const start = { x: at.x + dir.x * half(ev.box) * 0.5, y: at.y + dir.y * half(ev.box) * 0.5 }
      let spot: Point | null = free(rectAt(start, ev.box)) ? start : null
      for (let ringN = 1; !spot && ringN <= 60; ringN++) {
        for (let k = 0; k < 24; k++) {
          const t = Math.atan2(dir.y, dir.x) + ((k % 2 ? 1 : -1) * Math.ceil(k / 2) * Math.PI) / 12
          const p = { x: start.x + Math.cos(t) * ringN * 16, y: start.y + Math.sin(t) * ringN * 16 }
          if (free(rectAt(p, ev.box))) {
            spot = p
            break
          }
        }
      }
      put(ev.id, spot ?? start, ev.box)
    }
  }

  let x = 0
  let y = 0
  for (const r of rects.values()) {
    x = Math.max(x, Math.abs(r.x), Math.abs(r.x + r.w))
    y = Math.max(y, Math.abs(r.y), Math.abs(r.y + r.h))
  }
  return { points, extent: { x, y } }
}
