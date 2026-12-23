<script lang="ts" module>
  import type { NoteType } from './api';
  export const TYPE_NAME: Record<NoteType, string> = { 'dead-end': 'Dead end', decision: 'Decision', discovery: 'Discovery' };
</script>

<script lang="ts">
  let { type, dim = false, class: extra = '' }: { type: NoteType; dim?: boolean; class?: string } = $props();
  const color = { 'dead-end': 'text-dead-end', decision: 'text-decision', discovery: 'text-discovery' };
</script>

<!-- Small road signs: a street that stops, a fork with one way taken, a point on the way. -->
<svg viewBox="0 0 20 20" aria-hidden="true" class={['size-5 shrink-0', dim ? 'text-muted-foreground' : color[type], extra]} fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
  {#if type === 'dead-end'}
    <path d="M10 17V8" /><path d="M4 5h12" stroke-width="4" />
  {:else if type === 'decision'}
    <path d="M10 17v-5L4.500 6.500" opacity="0.4" /><path d="M10 17v-5l5.500-5.500M15.500 11V6.500H11" />
  {:else}
    <circle cx="10" cy="10" r="6.500" /><circle cx="10" cy="10" r="1.400" fill="currentColor" />
  {/if}
</svg>
