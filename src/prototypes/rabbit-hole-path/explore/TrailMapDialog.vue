<script setup lang="ts">
/**
 * A large dialog holding the rabbit hole as an Explore graph. The graph is
 * only mounted while the dialog is open, so nothing is fetched until then
 * and every open starts fresh.
 */
import { ref, watch } from 'vue'
import { CdxDialog, CdxProgressBar } from '@wikimedia/codex'

import type { Step } from '../useRabbitHole'
import ExploreGraph from './ExploreGraph.vue'

defineProps<{
  steps: Step[]
  current: number
}>()

const open = defineModel<boolean>('open', { required: true })

const emit = defineEmits<{ read: [index: number]; explore: [from: number, titles: string[]] }>()

/** The links around the current article are still blooming. */
const loading = ref(false)
watch(open, (isOpen) => {
  if (!isOpen) loading.value = false
})

function read(index: number) {
  open.value = false
  emit('read', index)
}

function explore(from: number, titles: string[]) {
  open.value = false
  emit('explore', from, titles)
}
</script>

<template>
  <CdxDialog
    v-model:open="open"
    class="trail-map-dialog"
    title="Your rabbit hole"
    hide-title
    use-close-button
    close-button-label="Close"
  >
    <CdxProgressBar
      v-if="loading"
      class="trail-map-dialog__progress"
      inline
      aria-label="Loading links"
    />
    <ExploreGraph
      v-if="open"
      :steps="steps"
      :current="current"
      @read="read"
      @explore="explore"
      @loading="loading = $event"
    />
  </CdxDialog>
</template>

<style>
/* Unscoped: CdxDialog teleports to <body> and puts this class on .cdx-dialog. */
.cdx-dialog.trail-map-dialog {
  position: relative;
  width: min(1200px, calc(100vw - 32px));
  max-width: none;
  height: min(85vh, 900px);
  max-height: calc(100vh - 32px);
}

.cdx-dialog.trail-map-dialog .cdx-dialog__body {
  display: flex;
  flex: 1;
  min-height: 0;
  padding: 0;
  overflow: hidden;
}

/* Loading the bloom: a bar along the dialog's top edge. */
.trail-map-dialog__progress.cdx-progress-bar {
  position: absolute;
  top: 0;
  right: 0;
  left: 0;
  z-index: 2;
}

/* Phones: the whole screen. */
@media (max-width: 639px) {
  .cdx-dialog.trail-map-dialog {
    width: 100vw;
    height: 100dvh;
    max-height: none;
    border: 0;
    border-radius: 0;
  }
}
</style>
