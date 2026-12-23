<script lang="ts">
  import { Button } from '$lib/components/ui/button';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Switch } from '$lib/components/ui/switch';
  import { Textarea } from '$lib/components/ui/textarea';
  import * as ToggleGroup from '$lib/components/ui/toggle-group';
  import { changeNote, createNote, type Note, type NoteType } from './api';
  import TypeMark, { TYPE_NAME } from './TypeMark.svelte';

  let { open = $bindable(), note, file, saved }: { open: boolean; note: Note | null; file: string; saved: (note: Note) => void } = $props();

  let type = $state<NoteType>('discovery');
  let title = $state('');
  let body = $state('');
  let scope = $state('');
  let tags = $state('');
  let expires = $state('');
  let pinned = $state(false);
  let problem = $state('');
  let similar = $state(false);
  let busy = $state(false);

  const splitHistory = (text: string) => text.split(/^## History$/m)[0]!.trim();
  $effect(() => {
    if (!open) return;
    type = note?.type ?? 'discovery';
    title = note?.title ?? '';
    body = note ? splitHistory(note.body) : '';
    scope = note?.scope.join('\n') ?? file;
    tags = note?.tags.join(', ') ?? '';
    expires = note?.expires ?? '';
    pinned = note?.pinned ?? false;
    problem = '';
    similar = false;
  });

  const list = (text: string, by: RegExp) => text.split(by).map((s) => s.trim()).filter(Boolean);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    problem = '';
    const fields = { type, title, body, scope: list(scope, /\n/), tags: list(tags, /,/), pinned, expires };
    try {
      saved(note ? await changeNote(note.id, fields) : await createNote({ ...fields, force: similar }));
      open = false;
    } catch (error) {
      problem = (error as Error).message;
      similar = problem.includes('says something very close');
      if (similar) problem = problem.replace(/ Update that note,.*/, ' Edit that one, or save this as well if they really differ.');
    } finally {
      busy = false;
    }
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
    <Dialog.Header>
      <Dialog.Title>{note ? 'Edit note' : 'New note'}</Dialog.Title>
      <Dialog.Description>{note ? 'The change is added to the note’s history.' : 'One finding that every later session should know.'}</Dialog.Description>
    </Dialog.Header>
    <form class="grid gap-4" onsubmit={save}>
      <ToggleGroup.Root type="single" variant="outline" value={type} onValueChange={(v) => v && (type = v as NoteType)} aria-label="Type">
        {#each ['dead-end', 'decision', 'discovery'] as const as t}
          <ToggleGroup.Item value={t}><TypeMark type={t} class="size-4" />{TYPE_NAME[t]}</ToggleGroup.Item>
        {/each}
      </ToggleGroup.Root>
      <div class="grid gap-1.5">
        <Label for="title">The finding, as a sentence</Label>
        <Input id="title" bind:value={title} required maxlength={160} placeholder="Caching user lookups breaks sign-out" />
      </div>
      <div class="grid gap-1.5">
        <Label for="body">What is true, why, and how you know</Label>
        <Textarea id="body" bind:value={body} required class="min-h-36" />
      </div>
      <div class="grid gap-1.5">
        <Label for="scope">Files it is about, one per line</Label>
        <Textarea id="scope" bind:value={scope} class="min-h-16 font-mono text-[0.82rem]" placeholder="src/auth/**" />
        <p class="text-muted-foreground text-xs">Agents see the note when they open one of these.</p>
      </div>
      <div class="grid gap-4 sm:grid-cols-2">
        <div class="grid gap-1.5"><Label for="tags">Tags, with commas</Label><Input id="tags" bind:value={tags} /></div>
        <div class="grid gap-1.5"><Label for="expires">Last day it applies</Label><Input id="expires" type="date" bind:value={expires} /></div>
      </div>
      <div class="flex items-center gap-2"><Switch id="pinned" bind:checked={pinned} /><Label for="pinned">Show at the start of every session</Label></div>
      {#if problem}<p role="alert" class="text-destructive text-sm">{problem}</p>{/if}
      <Dialog.Footer>
        <Button variant="outline" onclick={() => (open = false)}>Cancel</Button>
        <Button type="submit" disabled={busy}>{similar ? 'Save as well' : note ? 'Save changes' : 'Save note'}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
