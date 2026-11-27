<script setup lang="ts">
/**
 * The rabbit hole drawn as an Explore graph (ported from the Explore
 * prototype in Minerva prototypes / page previews). The reader's current
 * article is a card in the middle; the other steps of the rabbit hole ring
 * it, joined to the step each was reached from; and the articles its lead
 * links to "bloom" around those as thumbnails.
 *
 * Tapping any node zooms in to its full card and blooms its links in turn —
 * a thumbnail opens into a card first. Exploring like this doesn't touch the
 * rabbit hole: only a card's "Read more" does, which closes the map and goes
 * to that article (adding the cards that led there to the rabbit hole).
 * Drag to pan; pinch or the buttons step between three zoom levels
 * (cards → compact cards → dots).
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowReactive, watch } from 'vue'
import { CdxButton, CdxIcon } from '@wikimedia/codex'
import { cdxIconAdd, cdxIconQuotes, cdxIconSubtract } from '@wikimedia/codex-icons'

import type { Step } from '../useRabbitHole'
import {
  edgeKey,
  fetchArticleIntroLinks,
  fetchNodeConnections,
  fetchPageSummary,
  norm,
  scoreNode,
  type PageSummary,
} from './exploreApi'
import {
  ZOOMS,
  ZOOM_SCALES,
  cardBox,
  layoutGraph,
  thumbBox,
  type GraphLayout,
  type Item,
  type LayoutEvent,
  type Point,
  type Zoom,
} from './layout'

const props = defineProps<{
  steps: Step[]
  /** Index of the step the reader is on — outlined. -1 when off the path. */
  current: number
}>()

const emit = defineEmits<{
  /** "Read more" on a step of the rabbit hole. */
  read: [index: number]
  /** "Read more" on an explored card: the cards from step `from` that lead to it, in order. */
  explore: [from: number, titles: string[]]
  /** True while links are still blooming. */
  loading: [loading: boolean]
}>()

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches

/* ── Graph data ─────────────────────────────────────────────── */

/** The step in the middle: where the reader is (the last step if they're off the path). */
const centreIndex = props.steps[props.current] ? props.current : props.steps.length - 1
const stepId = (i: number) => `s:${i}`
const centreId = stepId(centreIndex)

interface GNode {
  id: string
  title: string
  /** A step of the rabbit hole, an explored card (an opened thumbnail), or a bloomed thumbnail. */
  kind: 'step' | 'card' | 'thumb'
  /** Steps: index in `steps`. */
  step?: number
  /** Explored cards and thumbnails: the card they bloomed from. */
  parent: string | null
  /** Explored cards and thumbnails: fetched when they bloomed. */
  summary?: PageSummary
  /** Thumbnails: image loaded, so the bloom animation can start (Explore waits for it too). */
  ready: boolean
  /** Thumbnails: bloom animation done — edges to it are drawn from then. */
  bloomed: boolean
  delay: number
  rot: number
  /** Cards: their own links' bloom. */
  bloom: 'none' | 'loading' | 'done'
}

const nodes = ref<GNode[]>(
  props.steps.map((s, i) => ({
    id: stepId(i),
    title: s.title,
    kind: 'step',
    step: i,
    parent: null,
    ready: true,
    bloomed: true,
    delay: 0,
    rot: 0,
    bloom: 'none',
  })),
)
const nodeById = computed(() => new Map(nodes.value.map((n) => [n.id, n])))
/** What's happened, in order — the layout replays it. */
const history = ref<
  (
    { type: 'bloom'; card: string; items: string[] } | { type: 'expand'; id: string; from: string }
  )[]
>([])
const connections = ref(new Set<string>())

/** Step summaries by normalised title: `undefined` loading, `null` unavailable. */
const summaries = shallowReactive(new Map<string, PageSummary | null>())
const summaryOf = (n: GNode) => (n.kind === 'step' ? summaries.get(norm(n.title)) : n.summary)

const loading = computed(() =>
  nodes.value.some((n) => n.bloom === 'loading' || (n.kind === 'thumb' && !n.ready)),
)
watch(loading, (value) => emit('loading', value), { immediate: true })

const abort = new AbortController()
const ROTS = [-5, 4, -3, 6, -7, 3, -4, 5]
const BLOOM_MAX = 16

/** Bloom a card's links around it: its lead's links that have images, best first (Explore keeps 16). */
async function bloom(id: string) {
  const node = nodeById.value.get(id)
  if (!node || node.kind === 'thumb' || node.bloom !== 'none') return
  node.bloom = 'loading'
  const { signal } = abort
  try {
    const links = (await fetchArticleIntroLinks(node.title, signal)).slice(0, 30)
    const taken = () => new Set(nodes.value.map((n) => norm(n.title)))
    const before = taken()
    const results = await Promise.all(
      links.filter((l) => !before.has(norm(l.title))).map((l) => fetchPageSummary(l.title, signal)),
    )
    if (signal.aborted) return
    // Check again: another bloom may have added some of these meanwhile.
    const now = taken()
    const seen = new Set<string>()
    const picked = results
      .filter((s): s is PageSummary => {
        if (!s?.thumbnail || now.has(norm(s.title)) || seen.has(norm(s.title))) return false
        seen.add(norm(s.title))
        return true
      })
      .sort((a, b) => scoreNode(b) - scoreNode(a))
      .slice(0, BLOOM_MAX)
    const fresh: GNode[] = picked.map((s, i) => ({
      id: `n:${norm(s.title)}`,
      title: s.title,
      kind: 'thumb',
      parent: id,
      summary: s,
      ready: false,
      bloomed: false,
      delay: i * 55,
      rot: ROTS[i % 8],
      bloom: 'none',
    }))
    nodes.value.push(...fresh)
    history.value.push({ type: 'bloom', card: id, items: fresh.map((n) => n.id) })

    // Which of the new thumbnails link to each other and to the cards (Explore's connections).
    const cardTitles = nodes.value.filter((n) => n.kind !== 'thumb').map((n) => n.title)
    const titles = [...new Set([...fresh.map((n) => n.title), ...cardTitles])].slice(0, 50)
    const conns = await fetchNodeConnections(titles, signal)
    if (!signal.aborted) connections.value = new Set([...connections.value, ...conns])
  } finally {
    node.bloom = 'done'
  }
}

/** Open a bloomed thumbnail into a card, where it is. */
function expand(node: GNode) {
  if (node.kind !== 'thumb' || !node.parent) return
  node.kind = 'card'
  history.value.push({ type: 'expand', id: node.id, from: node.parent })
}

function onThumbError(node: GNode) {
  nodes.value = nodes.value.filter((n) => n !== node)
  history.value = history.value.map((ev) =>
    ev.type === 'bloom' ? { ...ev, items: ev.items.filter((id) => id !== node.id) } : ev,
  )
}

async function load() {
  // Every step's summary (image + first sentence) — explored cards bring their own.
  const stepTitles = [...new Set(props.steps.map((s) => s.title))]
  for (const t of stepTitles) {
    void fetchPageSummary(t, abort.signal).then((s) => {
      if (!abort.signal.aborted) summaries.set(norm(t), s)
    })
  }
  // Connections between the steps themselves.
  void fetchNodeConnections(stepTitles.slice(0, 50), abort.signal).then((conns) => {
    if (!abort.signal.aborted) connections.value = new Set([...connections.value, ...conns])
  })
  await bloom(centreId)
}

/* ── Layout: one per zoom level, so labels never overlap at any of them ── */

const root = ref<HTMLElement | null>(null)
const vp = reactive({ w: 0, h: 0 })

let measureCtx: CanvasRenderingContext2D | null = null
const widths = new Map<string, number>()
/** Label text width, measured in the label font. */
function measure(text: string): number {
  let w = widths.get(text)
  if (w === undefined) {
    if (!measureCtx) {
      measureCtx = document.createElement('canvas').getContext('2d')
      // Same font as `.pp-graph-root` (Codex dialogs use plain sans-serif).
      if (measureCtx) measureCtx.font = '11px sans-serif'
    }
    w = measureCtx?.measureText(text).width ?? text.length * 6
    widths.set(text, w)
  }
  return w
}

type History = typeof history.value

function layoutAt(z: Zoom, hist: History, extraTitles?: Map<string, string>): GraphLayout {
  const titleOf = (id: string) => nodeById.value.get(id)?.title ?? extraTitles?.get(id) ?? id
  const card = (id: string): Item => ({
    id,
    box: cardBox(z, titleOf(id), id === centreId && props.current === centreIndex, measure),
  })
  const thumb = (id: string): Item => ({ id, box: thumbBox(z, titleOf(id), measure) })
  const ring = props.steps
    .map((_, i) => i)
    .filter((i) => i !== centreIndex)
    .map((i) => card(stepId(i)))
  const evs: LayoutEvent[] = hist.map((ev) =>
    ev.type === 'bloom'
      ? { type: 'bloom', card: ev.card, items: ev.items.map(thumb) }
      : { type: 'expand', id: ev.id, from: ev.from, box: card(ev.id).box },
  )
  return layoutGraph(card(centreId), ring, evs, vp.w && vp.h ? vp.w / vp.h : 1.5)
}

const layouts = computed(() => ZOOMS.map((z) => layoutAt(z, history.value)))

/* ── View: zoom, focus, pan ─────────────────────────────────── */

/** 0, -1 or -2. */
const zoom = ref<Zoom>(0)
/** Zoom tween: positions are drawn between the `from` and `to` layouts. */
const tween = reactive<{ from: Zoom; to: Zoom; t: number }>({ from: 0, to: 0, t: 1 })
/** Screen point (in the current layout) at the centre of the view. */
const focus = reactive<Point>({ x: 0, y: 0 })
/** Animate the world's transform (a pan to a node). */
const gliding = ref(false)
/** CSS shape-morph transitions while a zoom tweens. */
const morphing = ref(false)
/** Zoom class — switched a frame after `morphing` so transitions fire. */
const zoomClass = ref('pp-zoom-0')
const zoomClassFor = (z: Zoom) => ['pp-zoom-0', 'pp-zoom-m1', 'pp-zoom-m2'][-z]

const worldStyle = computed(() => ({
  transform: `translate(${vp.w / 2 - focus.x}px, ${vp.h / 2 - focus.y}px)`,
}))

const lerp = (a: number, b: number, t: number) => a + (b - a) * t

/** Where a node is drawn right now. */
function pointOf(id: string): Point | undefined {
  const b = layouts.value[-tween.to].points.get(id)
  if (!b || tween.t >= 1) return b
  const a = layouts.value[-tween.from].points.get(id)
  return a ? { x: lerp(a.x, b.x, tween.t), y: lerp(a.y, b.y, tween.t) } : b
}

let zoomRaf = 0
/** Step to a zoom level; `target` is where to look in the new layout (default: keep the view). */
function setZoom(level: number, target?: Point) {
  const next = Math.max(-2, Math.min(0, level)) as Zoom
  if (next === zoom.value) {
    if (target) panTo(target)
    return
  }
  const from = zoom.value
  zoom.value = next
  cancelAnimationFrame(zoomRaf)
  gliding.value = false
  const ratio = ZOOM_SCALES[-next] / ZOOM_SCALES[-from]
  const focusFrom = { ...focus }
  const focusTo = target ?? { x: focus.x * ratio, y: focus.y * ratio }
  const duration = reducedMotion ? 0 : 620
  morphing.value = !reducedMotion
  const apply = (t: number) => {
    tween.t = t
    focus.x = lerp(focusFrom.x, focusTo.x, t)
    focus.y = lerp(focusFrom.y, focusTo.y, t)
  }
  tween.from = from
  tween.to = next
  apply(0)
  requestAnimationFrame(() => {
    zoomClass.value = zoomClassFor(next)
    const finish = () => {
      apply(1)
      tween.from = next
      morphing.value = false
    }
    if (!duration) return finish()
    const start = performance.now()
    const ease = (t: number) => (t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t)
    const tick = (now: number) => {
      const raw = Math.min((now - start) / duration, 1)
      apply(ease(raw))
      if (raw < 1) zoomRaf = requestAnimationFrame(tick)
      else finish()
    }
    zoomRaf = requestAnimationFrame(tick)
  })
}

function panTo(p: Point) {
  gliding.value = !reducedMotion
  focus.x = p.x
  focus.y = p.y
}

/** Zoom in to a node's full card, centred, and bloom its links. */
function open(node: GNode) {
  if (swallowClick()) return
  expand(node)
  const target = layouts.value[0].points.get(node.id)
  if (target) setZoom(0, target)
  void bloom(node.id)
}

/** "Read more": go to that article — through the explored cards that led there, if any. */
function onRead(node: GNode) {
  if (swallowClick()) return
  if (node.kind === 'step') return emit('read', node.step!)
  const titles: string[] = []
  let at: GNode | undefined = node
  while (at && at.kind !== 'step') {
    titles.unshift(at.title)
    at = at.parent ? nodeById.value.get(at.parent) : undefined
  }
  if (at?.step !== undefined) emit('explore', at.step, titles)
}

/**
 * Open centred on the reader's current article, at the closest zoom at which
 * it, the ring of steps around it and its bloom all fit.
 */
function fitView() {
  if (!vp.w) return
  const PAD = 16
  // Before the bloom arrives, plan for a full one so the view doesn't jump.
  const placeholders = new Map(
    Array.from({ length: BLOOM_MAX }, (_, i) => [`placeholder:${i}`, 'Placeholder article']),
  )
  const hist: History = history.value.length
    ? history.value
    : [{ type: 'bloom', card: centreId, items: [...placeholders.keys()] }]
  const level =
    ZOOMS.find((z) => {
      const e = layoutAt(z, hist, placeholders).extent
      return e.x * 2 + PAD * 2 <= vp.w && e.y * 2 + PAD * 2 <= vp.h
    }) ?? -2
  zoom.value = level
  tween.from = level
  tween.to = level
  tween.t = 1
  zoomClass.value = zoomClassFor(level)
  focus.x = 0
  focus.y = 0
}

/* Pointer pan (6px threshold, click after a drag is swallowed) and pinch to step zoom. */
const pointers = new Map<number, Point>()
let drag: { start: Point; focus: Point; active: boolean } | null = null
let pinchBase = 0
let dragged = false
const dragging = ref(false)

function swallowClick() {
  if (!dragged) return false
  dragged = false
  return true
}

const pinchDistance = () => {
  const [a, b] = [...pointers.values()]
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function onPointerDown(e: PointerEvent) {
  if (e.button !== 0) return
  if ((e.target as HTMLElement).closest('.pp-zoom-ctrl')) return
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
  dragged = false
  if (pointers.size === 1) {
    drag = { start: { x: e.clientX, y: e.clientY }, focus: { ...focus }, active: false }
  } else if (pointers.size === 2) {
    drag = null
    pinchBase = pinchDistance()
  }
}

function onPointerMove(e: PointerEvent) {
  if (!pointers.has(e.pointerId)) return
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
  if (pointers.size === 2 && pinchBase) {
    const ratio = pinchDistance() / pinchBase
    if (ratio > 1.3 || ratio < 0.77) {
      setZoom(zoom.value + (ratio > 1 ? 1 : -1))
      pinchBase = pinchDistance()
      dragged = true
    }
    return
  }
  if (!drag) return
  const dx = e.clientX - drag.start.x
  const dy = e.clientY - drag.start.y
  if (!drag.active && Math.hypot(dx, dy) < 6) return
  if (!drag.active) {
    drag.active = true
    dragging.value = true
    gliding.value = false
    root.value?.setPointerCapture(e.pointerId)
  }
  focus.x = drag.focus.x - dx
  focus.y = drag.focus.y - dy
}

function onPointerUp(e: PointerEvent) {
  pointers.delete(e.pointerId)
  if (drag?.active) dragged = true
  if (pointers.size < 2) pinchBase = 0
  if (pointers.size === 0) {
    drag = null
    dragging.value = false
  }
}

/* Trackpad: two-finger scroll pans, pinch (ctrl + wheel) steps the zoom. */
let wheelZoom = 0
function onWheel(e: WheelEvent) {
  e.preventDefault()
  gliding.value = false
  if (e.ctrlKey) {
    wheelZoom += e.deltaY
    if (Math.abs(wheelZoom) > 40) {
      setZoom(zoom.value + (wheelZoom < 0 ? 1 : -1))
      wheelZoom = 0
    }
    return
  }
  focus.x += e.deltaX
  focus.y += e.deltaY
}

let resizeObserver: ResizeObserver | null = null
let fitted = false
onMounted(() => {
  resizeObserver = new ResizeObserver(([entry]) => {
    vp.w = entry.contentRect.width
    vp.h = entry.contentRect.height
    if (!fitted && vp.w) {
      fitted = true
      fitView()
    }
  })
  if (root.value) resizeObserver.observe(root.value)
  void load()
})

onBeforeUnmount(() => {
  abort.abort()
  resizeObserver?.disconnect()
  cancelAnimationFrame(zoomRaf)
  emit('loading', false)
})

/* ── Drawing ────────────────────────────────────────────────── */

interface Drawn {
  node: GNode
  x: number
  y: number
}
const placed = computed(() =>
  nodes.value
    .map((node) => ({ node, at: pointOf(node.id) }))
    .filter((d): d is { node: GNode; at: Point } => !!d.at)
    .map(({ node, at }) => ({ node, x: at.x, y: at.y })),
)
const cards = computed<Drawn[]>(() => placed.value.filter((d) => d.node.kind !== 'thumb'))
const thumbs = computed<Drawn[]>(() => placed.value.filter((d) => d.node.kind === 'thumb'))

/** First sentence with the article's title in bold, as Explore shows it. */
function sentenceParts(node: GNode): { text: string; bold: boolean }[] {
  const summary = summaryOf(node)
  const text = summary?.sentence
  if (!text) return []
  const name = summary?.title ?? node.title
  const at = text.toLowerCase().indexOf(name.toLowerCase())
  if (at < 0) return [{ text, bold: false }]
  return [
    { text: text.slice(0, at), bold: false },
    { text: text.slice(at, at + name.length), bold: true },
    { text: text.slice(at + name.length), bold: false },
  ]
}

interface Line {
  key: string
  x1: number
  y1: number
  x2: number
  y2: number
  kind: 'path' | 'explored' | 'link' | 'faint'
}

/** Explore's `redrawAllLines` rules. */
const lines = computed<Line[]>(() => {
  const out: Line[] = []
  const add = (key: string, a: Point, b: Point, kind: Line['kind']) =>
    out.push({ key, x1: a.x, y1: a.y, x2: b.x, y2: b.y, kind })
  const connected = (a: GNode, b: GNode) => connections.value.has(edgeKey(a.title, b.title))
  const at = new Map(placed.value.map((d) => [d.node.id, d]))
  const cs = cards.value
  const ts = thumbs.value.filter((d) => d.node.bloomed)

  // A card → the thumbnails it bloomed.
  for (const t of ts) {
    const p = t.node.parent ? at.get(t.node.parent) : undefined
    if (p) add(`b-${t.node.id}`, p, t, 'link')
  }
  // Thumbnail ↔ thumbnail that link to each other on Wikipedia.
  for (let i = 0; i < ts.length; i++)
    for (let j = i + 1; j < ts.length; j++)
      if (connected(ts[i].node, ts[j].node))
        add(`t-${ts[i].node.id}-${ts[j].node.id}`, ts[i], ts[j], 'link')
  // Card ↔ card that link to each other.
  for (let i = 0; i < cs.length; i++)
    for (let j = i + 1; j < cs.length; j++)
      if (norm(cs[i].node.title) !== norm(cs[j].node.title) && connected(cs[i].node, cs[j].node))
        add(`c-${cs[i].node.id}-${cs[j].node.id}`, cs[i], cs[j], 'path')
  // A card ↔ another card's thumbnail it links to.
  for (const t of ts)
    for (const c of cs)
      if (c.node.id !== t.node.parent && connected(t.node, c.node))
        add(`x-${c.node.id}-${t.node.id}`, c, t, 'faint')
  // The rabbit hole: each step from the step it was reached from.
  props.steps.forEach((step, i) => {
    const a = step.parent != null ? at.get(stepId(step.parent)) : undefined
    const b = at.get(stepId(i))
    if (a && b) add(`p-${i}`, a, b, 'path')
  })
  // An explored card from the card it was opened from.
  for (const c of cs) {
    if (c.node.kind !== 'card' || !c.node.parent) continue
    const p = at.get(c.node.parent)
    if (p) add(`e-${c.node.id}`, p, c, 'explored')
  }
  return out
})

const zoomLabel = computed(() => ['Cards', 'Compact', 'Dots'][-zoom.value])
const wikiUrl = (title: string) =>
  `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`
</script>

<template>
  <div
    ref="root"
    class="pp-graph-root"
    :class="{ 'pp-dragging': dragging }"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @wheel="onWheel"
  >
    <div
      class="pp-world"
      :class="[zoomClass, { 'pp-gliding': gliding, 'pp-zoom-morphing': morphing }]"
      :style="worldStyle"
      @transitionend.self="gliding = false"
    >
      <svg class="pp-edges" aria-hidden="true">
        <line
          v-for="l in lines"
          :key="l.key"
          :x1="l.x1"
          :y1="l.y1"
          :x2="l.x2"
          :y2="l.y2"
          :class="`pp-edge pp-edge--${l.kind}`"
        />
      </svg>

      <div
        v-for="t in thumbs"
        :key="t.node.id"
        class="pp-thumb-anchor"
        :style="{ left: `${t.x}px`, top: `${t.y}px` }"
      >
        <button
          type="button"
          class="pp-node"
          :class="{ 'pp-node--ready': t.node.ready }"
          :style="{ '--bloom-rot': `${t.node.rot}deg`, animationDelay: `${t.node.delay}ms` }"
          :aria-label="`Open ${t.node.title}`"
          @click="open(t.node)"
          @animationend="t.node.bloomed = true"
        >
          <span class="pp-node-dot" />
          <img
            :src="t.node.summary?.thumbnail ?? ''"
            alt=""
            draggable="false"
            @load="t.node.ready = true"
            @error="onThumbError(t.node)"
          />
          <span class="pp-caption">{{ t.node.title }}</span>
        </button>
      </div>

      <div
        v-for="card in cards"
        :key="card.node.id"
        class="pp-card-anchor"
        :style="{ left: `${card.x}px`, top: `${card.y}px` }"
      >
        <div
          class="pp-card"
          :class="{
            'pp-card--current': card.node.id === centreId && props.current === centreIndex,
            'pp-card--explored': card.node.kind === 'card',
          }"
          role="button"
          tabindex="0"
          :aria-label="card.node.title"
          :aria-current="
            card.node.id === centreId && props.current === centreIndex ? 'step' : undefined
          "
          @click="open(card.node)"
          @keydown.enter.self="open(card.node)"
        >
          <div class="pp-card-body">
            <div v-if="summaryOf(card.node)?.thumbnail" class="pp-card-img-wrap">
              <img
                class="pp-card-img"
                :src="summaryOf(card.node)!.thumbnail!"
                alt=""
                draggable="false"
              />
            </div>
            <div class="pp-card-quote">
              <CdxIcon class="pp-quote-icon" :icon="cdxIconQuotes" size="small" />
              <div class="pp-card-text">
                <template v-if="summaryOf(card.node) === undefined">Loading…</template>
                <template v-else-if="summaryOf(card.node) === null">
                  <b>{{ card.node.title }}</b> — preview unavailable.
                </template>
                <template v-else>
                  <template v-for="(part, i) in sentenceParts(card.node)" :key="i">
                    <b v-if="part.bold">{{ part.text }}</b>
                    <template v-else>{{ part.text }}</template>
                  </template>
                </template>
              </div>
            </div>
          </div>
          <div class="pp-readmore-row">
            <a
              class="pp-readmore"
              :href="wikiUrl(card.node.title)"
              @click.prevent.stop="onRead(card.node)"
            >
              Read more
            </a>
          </div>
          <div class="pp-card-thumb-label">{{ card.node.title }}</div>
          <div class="pp-card-dot-label">{{ card.node.title }}</div>
        </div>
      </div>
    </div>

    <div class="pp-zoom-ctrl" role="group" :aria-label="`Zoom: ${zoomLabel}`">
      <CdxButton
        weight="quiet"
        aria-label="Zoom in"
        :disabled="zoom >= 0"
        @click="setZoom(zoom + 1)"
      >
        <CdxIcon :icon="cdxIconAdd" />
      </CdxButton>
      <CdxButton
        weight="quiet"
        aria-label="Zoom out"
        :disabled="zoom <= -2"
        @click="setZoom(zoom - 1)"
      >
        <CdxIcon :icon="cdxIconSubtract" />
      </CdxButton>
    </div>
  </div>
</template>

<style scoped>
/* Ported from the Explore prototype's pp-* styles; colours are Codex tokens. */
.pp-graph-root {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background-color: var(--background-color-neutral-subtle, #f8f9fa);
  /* Label widths are measured in this font (see `measure`). */
  font-family: sans-serif;
  cursor: grab;
  user-select: none;
  touch-action: none;
}

.pp-graph-root.pp-dragging {
  cursor: grabbing;
}

.pp-world {
  position: absolute;
  top: 0;
  left: 0;
  width: 0;
  height: 0;
  will-change: transform;
}

.pp-world.pp-gliding {
  transition: transform 0.65s cubic-bezier(0.25, 0.46, 0.45, 0.94);
}

.pp-edges {
  position: absolute;
  top: 0;
  left: 0;
  width: 1px;
  height: 1px;
  overflow: visible;
  pointer-events: none;
}

.pp-edge {
  stroke: var(--color-progressive, #36c);
  stroke-width: 1;
  opacity: 0.65;
}

.pp-edge--path {
  stroke-width: 2;
  opacity: 0.85;
}

.pp-edge--explored {
  stroke-width: 2;
  stroke-dasharray: 4 4;
  opacity: 0.85;
}

.pp-edge--faint {
  opacity: 0.45;
}

/* ── Cards: the steps of the rabbit hole ── */
.pp-card-anchor {
  position: absolute;
  width: 0;
  height: 0;
  overflow: visible;
}

.pp-card {
  position: absolute;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  width: 277px;
  padding: 12px 12px 12px;
  overflow: hidden;
  transform: translate(-50%, -50%);
  border-radius: var(--border-radius-base, 2px);
  background-color: var(--background-color-base, #fff);
  box-shadow:
    0 4px 8px rgba(0, 0, 0, 0.06),
    0 0 16px rgba(0, 0, 0, 0.06);
  cursor: pointer;
  animation: pp-fadein 0.18s ease-out;
}

.pp-card:focus-visible {
  outline: 2px solid var(--color-progressive, #36c);
  outline-offset: 2px;
}

/* Where the reader is now. */
.pp-card--current {
  box-shadow:
    0 0 0 2px var(--color-progressive, #36c),
    0 4px 8px rgba(0, 0, 0, 0.06),
    0 0 16px rgba(0, 0, 0, 0.06);
}

@keyframes pp-fadein {
  from {
    opacity: 0;
    transform: translate(-50%, -48%);
  }
  to {
    opacity: 1;
    transform: translate(-50%, -50%);
  }
}

.pp-card-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
}

.pp-card-img-wrap {
  flex-shrink: 0;
  width: 100%;
  height: 138px;
  overflow: hidden;
  border-radius: var(--border-radius-base, 2px);
  background-color: var(--background-color-interactive, #eaecf0);
}

.pp-card-img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.pp-card-quote {
  box-sizing: border-box;
  width: 100%;
  max-height: 220px;
  padding: 0 8px 4px;
  overflow: hidden;
}

.pp-quote-icon {
  display: block;
  margin-bottom: 3px;
  color: var(--color-subtle, #54595d);
}

.pp-card-text {
  font-family: var(--font-family-serif, 'Linux Libertine', Georgia, Times, serif);
  display: -webkit-box;
  overflow: hidden;
  font-size: 14px;
  line-height: 22px;
  color: var(--color-base, #202122);
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 4;
}

.pp-readmore-row {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  width: 100%;
  max-height: 42px;
  padding-top: 6px;
  overflow: hidden;
}

.pp-readmore {
  font-size: 14px;
  line-height: 20px;
  color: var(--color-progressive, #36c);
  text-decoration: none;
  white-space: nowrap;
}

.pp-readmore:hover {
  text-decoration: underline;
}

/* ── Thumbnails: the bloom around the centre ── */
.pp-thumb-anchor {
  position: absolute;
  width: 0;
  height: 0;
  overflow: visible;
}

/* Centred on its point; `translate` leaves `transform` free for the bloom. */
.pp-node {
  position: absolute;
  top: 0;
  left: 0;
  box-sizing: border-box;
  display: block;
  width: 100px;
  padding: 0;
  translate: -50% -50%;
  overflow: hidden;
  border: 1px solid var(--border-color-subtle, #c8ccd1);
  border-radius: var(--border-radius-base, 2px);
  background-color: var(--background-color-base, #fff);
  font: inherit;
  text-align: left;
  cursor: pointer;
  opacity: 0;
  will-change: transform, opacity;
}

.pp-node--ready {
  animation: pp-bloom 420ms cubic-bezier(0.34, 1.2, 0.64, 1) forwards;
}

.pp-node:focus-visible {
  outline: 2px solid var(--color-progressive, #36c);
}

.pp-node img {
  display: block;
  width: 100%;
  height: 100px;
  max-height: 100px;
  overflow: hidden;
  object-fit: cover;
  pointer-events: none;
}

.pp-caption {
  display: -webkit-box;
  padding: 3px 4px;
  overflow: hidden;
  font-size: 11px;
  line-height: 14px;
  color: var(--color-base, #202122);
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

@keyframes pp-bloom {
  0% {
    opacity: 0;
    transform: scale(0.1) rotate(var(--bloom-rot, 0deg));
  }
  65% {
    opacity: 1;
    transform: scale(1.07) rotate(0deg);
  }
  100% {
    opacity: 1;
    transform: scale(1) rotate(0deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .pp-node--ready {
    animation-duration: 1ms;
    animation-delay: 0ms !important;
  }
  .pp-card {
    animation: none;
  }
}

/* ── Zoom controls ── */
.pp-zoom-ctrl {
  position: absolute;
  right: 16px;
  bottom: 16px;
  z-index: 3;
  display: flex;
  overflow: hidden;
  border: 1px solid var(--border-color-subtle, #c8ccd1);
  border-radius: var(--border-radius-base, 2px);
  background-color: var(--background-color-base, #fff);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18);
  cursor: default;
}

.pp-zoom-ctrl :deep(.cdx-button) {
  border-radius: 0;
}

/* ── Zoom level looks ── */
.pp-node-dot {
  display: block;
  flex-shrink: 0;
  width: 0;
  height: 0;
  border-radius: 50%;
  background-color: var(--color-progressive, #36c);
  opacity: 0;
}

.pp-card-thumb-label {
  width: 100%;
  max-height: 0;
  padding: 4px 6px 0;
  overflow: hidden;
  box-sizing: border-box;
  font-size: 11px;
  line-height: 14px;
  color: var(--color-base, #202122);
  white-space: nowrap;
  text-overflow: ellipsis;
  opacity: 0;
}

/*
 * Dot labels sit centred under their dot, at most two lines — layout.ts
 * reserves exactly this box (LABEL_MAX_W, 14px lines, 2px × 4px padding).
 */
.pp-card-dot-label {
  position: absolute;
  top: calc(100% + 4px);
  left: 50%;
  display: -webkit-box;
  box-sizing: border-box;
  width: max-content;
  max-width: 110px;
  padding: 2px 4px;
  overflow: hidden;
  border-radius: 3px;
  background-color: var(--background-color-base, #fff);
  font-size: 11px;
  line-height: 14px;
  color: var(--color-progressive, #36c);
  text-align: center;
  transform: translateX(-50%);
  opacity: 0;
  pointer-events: none;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.pp-card--current > .pp-card-dot-label {
  top: calc(100% + 9px);
}

/* Zoom −1: card → compact thumb; thumbnail → labelled dot. */
.pp-zoom-m1 .pp-card {
  width: 130px;
  padding: 4px;
}
.pp-zoom-m1 .pp-card-quote,
.pp-zoom-m1 .pp-readmore-row {
  max-height: 0;
  padding: 0;
  opacity: 0;
  pointer-events: none;
}
.pp-zoom-m1 .pp-card-img-wrap {
  height: 88px;
}
.pp-zoom-m1 .pp-card-thumb-label {
  max-height: 30px;
  opacity: 1;
}
.pp-zoom-m1 .pp-node,
.pp-zoom-m2 .pp-node {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  width: max-content;
  height: auto;
  overflow: visible;
  border-color: transparent;
  background: transparent;
  /* The dot is the point. */
  translate: -50% -6px;
}
.pp-zoom-m1 .pp-node img,
.pp-zoom-m2 .pp-node img {
  width: 0;
  max-height: 0;
  overflow: hidden;
  opacity: 0;
}
.pp-zoom-m1 .pp-node-dot,
.pp-zoom-m2 .pp-node-dot {
  width: 12px;
  height: 12px;
  opacity: 1;
}
.pp-zoom-m1 .pp-caption {
  box-sizing: border-box;
  max-width: 110px;
  padding: 2px 4px;
  border-radius: 3px;
  background-color: var(--background-color-base, #fff);
  color: var(--color-progressive, #36c);
  text-align: center;
}

/* Zoom −2: card → dot with a label; thumbnail → bare dot. */
.pp-zoom-m2 .pp-card {
  width: 14px;
  height: 14px;
  padding: 0;
  overflow: visible;
  border-radius: 50%;
  background-color: var(--color-progressive, #36c);
  box-shadow: none;
}
.pp-zoom-m2 .pp-card--current {
  box-shadow:
    0 0 0 3px var(--background-color-base, #fff),
    0 0 0 5px var(--color-progressive, #36c);
}
/* Explored, not yet in the rabbit hole: a hollow dot. */
.pp-zoom-m2 .pp-card--explored {
  background-color: var(--background-color-base, #fff);
  box-shadow: inset 0 0 0 3px var(--color-progressive, #36c);
}
.pp-zoom-m2 .pp-card > * {
  opacity: 0;
  pointer-events: none;
}
.pp-zoom-m2 .pp-card > .pp-card-dot-label {
  opacity: 1;
}
.pp-zoom-m2 .pp-caption {
  display: none;
}

/* Shape-morph transitions while a zoom tweens. */
.pp-zoom-morphing .pp-card {
  transition:
    width 0.5s cubic-bezier(0.4, 0, 0.2, 1),
    border-radius 0.45s ease,
    background-color 0.4s ease,
    box-shadow 0.4s ease,
    padding 0.4s ease;
}
.pp-zoom-morphing .pp-card-img-wrap {
  transition: height 0.5s cubic-bezier(0.4, 0, 0.2, 1);
}
.pp-zoom-morphing .pp-card-quote,
.pp-zoom-morphing .pp-readmore-row {
  transition:
    max-height 0.4s cubic-bezier(0.4, 0, 0.2, 1),
    opacity 0.3s ease;
}
.pp-zoom-morphing .pp-card-thumb-label {
  transition:
    opacity 0.35s ease,
    max-height 0.4s cubic-bezier(0.4, 0, 0.2, 1);
}
.pp-zoom-morphing .pp-card-dot-label {
  transition: opacity 0.35s ease 0.35s;
}
.pp-zoom-morphing .pp-node-dot {
  transition:
    width 0.45s cubic-bezier(0.34, 1.1, 0.64, 1),
    height 0.45s cubic-bezier(0.34, 1.1, 0.64, 1),
    opacity 0.3s ease;
}
.pp-zoom-morphing .pp-caption,
.pp-zoom-morphing .pp-node img {
  transition: opacity 0.3s ease;
}
.pp-zoom-morphing .pp-node {
  transition: translate 0.4s ease;
}
</style>
