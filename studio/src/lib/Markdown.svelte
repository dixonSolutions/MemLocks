<script lang="ts">
  import { blocks, type Inline } from './markdown';
  let { source, open }: { source: string; open: (id: string) => void } = $props();
</script>

{#snippet run(parts: Inline[])}{#each parts as p}{#if p.kind === 'code'}<code class="bg-muted rounded px-1 py-0.5 font-mono text-[0.88em] break-words">{p.text}</code>{:else if p.kind === 'bold'}<strong class="font-semibold">{p.text}</strong>{:else if p.kind === 'italic'}<em>{p.text}</em>{:else if p.kind === 'link'}<a class="text-primary underline underline-offset-2 break-words" href={p.href} target="_blank" rel="noreferrer">{p.text}</a>{:else if p.kind === 'note'}<button class="text-primary underline underline-offset-2" onclick={() => open(p.text)}>{p.text}</button>{:else}{p.text}{/if}{/each}{/snippet}

<div class="space-y-3 text-[0.95rem] leading-relaxed">
  {#each blocks(source) as block}
    {#if block.kind === 'code'}
      <pre class="bg-muted overflow-x-auto rounded-md p-3 font-mono text-[0.82rem] leading-normal">{block.text}</pre>
    {:else if block.kind === 'h'}
      <h3 class="pt-2 font-semibold">{@render run(block.inline)}</h3>
    {:else if block.kind === 'quote'}
      <blockquote class="border-input text-muted-foreground border-l-2 pl-3">{@render run(block.inline)}</blockquote>
    {:else if block.kind === 'list'}
      <svelte:element this={block.ordered ? 'ol' : 'ul'} class={['space-y-1 pl-5', block.ordered ? 'list-decimal' : 'list-disc']}>
        {#each block.items as item}<li>{#if item.done !== undefined}<span class="text-muted-foreground">{item.done ? 'Done: ' : 'Open: '}</span>{/if}{@render run(item.inline)}</li>{/each}
      </svelte:element>
    {:else}
      <p>{@render run(block.inline)}</p>
    {/if}
  {/each}
</div>
