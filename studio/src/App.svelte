<script lang="ts">
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import Check from '@lucide/svelte/icons/check';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Pin from '@lucide/svelte/icons/pin';
  import Plus from '@lucide/svelte/icons/plus';
  import { onMount, tick } from 'svelte';
  import { Button } from '$lib/components/ui/button';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Switch } from '$lib/components/ui/switch';
  import * as ToggleGroup from '$lib/components/ui/toggle-group';
  import { age, changeNote, getState, localDay, notesForFile, onChange, searchWords, type Note, type NoteType, type State } from './lib/api';
  import Markdown from './lib/Markdown.svelte';
  import NoteEditor from './lib/NoteEditor.svelte';
  import TypeMark, { TYPE_NAME } from './lib/TypeMark.svelte';

  let data = $state<State | null>(null);
  let problem = $state('');
  let mode = $state<'words' | 'file'>('words');
  let query = $state('');
  /** Ids in search order; null when nothing is searched. */
  let found = $state<string[] | null>(null);
  let pastWork = $state<{ id: string; title: string; updated: string }[]>([]);
  let type = $state<NoteType | 'all'>('all');
  let showOld = $state(false);
  let selectedId = $state(location.hash.slice(1));
  let editing = $state(false);
  let editNote = $state<Note | null>(null);
  let retiring = $state(false);
  let reason = $state('');
  let searchBox = $state<HTMLElement | null>(null);

  const PLURAL = { 'dead-end': 'Dead ends', decision: 'Decisions', discovery: 'Discoveries' };
  const isOld = (n: Note) => n.status !== 'active' || n.expired;
  const notes = $derived(data?.notes ?? []);
  const oldCount = $derived(notes.filter(isOld).length);
  const visible = $derived.by(() => {
    const base = found ? found.map((id) => notes.find((n) => n.id === id)).filter((n) => !!n) : [...notes].sort((a, b) => b.updated.localeCompare(a.updated));
    return base.filter((n) => (type === 'all' || n.type === type) && (showOld || !isOld(n)));
  });
  const groups = $derived.by(() => {
    if (found) return [{ name: mode === 'file' ? 'Shown when this file is opened' : 'Best match first', items: visible }];
    const out: { name: string; items: Note[] }[] = [];
    const pinned = visible.filter((n) => n.pinned);
    if (pinned.length) out.push({ name: 'Every session', items: pinned });
    for (const n of visible.filter((n) => !n.pinned)) {
      const name = new Date(n.updated).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
      if (out.at(-1)?.name === name) out.at(-1)!.items.push(n);
      else out.push({ name, items: [n] });
    }
    return out.filter((g) => g.items.length);
  });
  const selected = $derived(notes.find((n) => n.id === selectedId) ?? null);
  const bodyParts = $derived((selected?.body ?? '').split(/^## History$/m));

  async function load() {
    try {
      data = await getState();
      problem = '';
      await runSearch();
    } catch (error) {
      problem = (error as Error).message;
    }
  }

  let latest = 0;
  async function runSearch() {
    const mine = ++latest;
    const q = query.trim();
    if (!q) {
      found = null;
      pastWork = [];
      return;
    }
    try {
      const result = mode === 'file' ? { ...(await notesForFile(q)), locks: [] } : await searchWords(q);
      if (mine !== latest) return;
      found = result.notes;
      pastWork = result.locks;
    } catch (error) {
      problem = (error as Error).message;
    }
  }
  let timer: ReturnType<typeof setTimeout>;
  function typed() {
    clearTimeout(timer);
    timer = setTimeout(runSearch, 120);
  }

  onMount(() => {
    void load();
    return onChange(load);
  });

  function select(id: string) {
    selectedId = id;
    history.replaceState(null, '', id ? `#${id}` : location.pathname);
  }
  function edit(note: Note | null) {
    editNote = note;
    editing = true;
  }
  async function change(what: object): Promise<boolean> {
    if (!selected) return false;
    try {
      await changeNote(selected.id, what);
      await load();
      return true;
    } catch (error) {
      problem = (error as Error).message;
      return false;
    }
  }
  async function retire(event: SubmitEvent) {
    event.preventDefault();
    if (await change({ status: 'retired', reason })) {
      retiring = false;
      reason = '';
    }
  }

  async function keys(event: KeyboardEvent) {
    if (editing || retiring || event.ctrlKey || event.metaKey || event.altKey) return;
    const inField = (event.target as HTMLElement).matches('input, textarea');
    if (event.key === '/' && !inField) {
      event.preventDefault();
      searchBox?.focus();
    } else if (event.key === 'n' && !inField) {
      event.preventDefault();
      edit(null);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const flat = groups.flatMap((g) => g.items);
      if (!flat.length || (event.target as HTMLElement).closest('[role=radiogroup], [role=group]')) return;
      event.preventDefault();
      const at = flat.findIndex((n) => n.id === selectedId);
      const next = flat[Math.min(flat.length - 1, Math.max(0, at + (event.key === 'ArrowDown' ? 1 : -1)))]!;
      select(next.id);
      await tick();
      document.getElementById(`row-${next.id}`)?.scrollIntoView({ block: 'nearest' });
    }
  }
  const staleText = (n: Note) => (n.stale ? `${n.stale >= 100 ? '100+' : n.stale} commit${n.stale === 1 ? '' : 's'} since` : '');
</script>

<svelte:window onkeydown={keys} />
<svelte:head><title>{data ? `${data.project} · MemLocks` : 'MemLocks Studio'}</title></svelte:head>

<div class="grid h-dvh grid-rows-1 md:grid-cols-[minmax(20rem,26rem)_1fr]">
  <!-- List -->
  <section class={['bg-card flex min-h-0 flex-col border-r', selected && 'max-md:hidden']} aria-label="Notes">
    <header class="space-y-3 border-b p-4">
      <div class="flex items-center gap-2">
        <img src="/icon.svg" alt="" class="size-6" />
        <h1 class="min-w-0 flex-1 truncate font-semibold">{data?.project ?? 'MemLocks'}</h1>
        <Button size="sm" onclick={() => edit(null)}><Plus />New note</Button>
      </div>
      <div class="flex">
        <ToggleGroup.Root
          type="single"
          variant="outline"
          value={mode}
          aria-label="Search by"
          onValueChange={(v) => {
            if (!v) return;
            mode = v as typeof mode;
            void runSearch();
            searchBox?.focus();
          }}
        >
          <ToggleGroup.Item value="words">Words</ToggleGroup.Item>
          <ToggleGroup.Item value="file" class="rounded-r-none!">File</ToggleGroup.Item>
        </ToggleGroup.Root>
        <Input
          bind:ref={searchBox}
          bind:value={query}
          oninput={typed}
          type="search"
          class={['rounded-l-none border-l-0', mode === 'file' && 'font-mono md:text-[0.82rem]']}
          aria-label={mode === 'file' ? 'File path' : 'Search words'}
          placeholder={mode === 'file' ? 'src/auth/login.ts' : 'Search notes'}
        />
      </div>
      <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
        <ToggleGroup.Root type="single" size="sm" spacing={1} value={type} onValueChange={(v) => (type = (v || 'all') as typeof type)} aria-label="Type" class="-ml-2">
          <ToggleGroup.Item value="all">All</ToggleGroup.Item>
          {#each ['dead-end', 'decision', 'discovery'] as const as t}
            <ToggleGroup.Item value={t}>{PLURAL[t]}</ToggleGroup.Item>
          {/each}
        </ToggleGroup.Root>
        {#if oldCount}
          <div class="flex items-center gap-2"><Switch id="old" size="sm" bind:checked={showOld} /><Label for="old" class="text-muted-foreground text-[0.8rem] font-normal">Replaced and retired ({oldCount})</Label></div>
        {/if}
      </div>
    </header>

    {#if problem}<p role="alert" class="text-destructive border-b p-4 text-sm">{problem}</p>{/if}

    <div class="min-h-0 flex-1 overflow-y-auto pb-6">
      {#each data?.broken ?? [] as b}
        <p class="text-destructive border-b px-4 py-2 text-sm"><span class="font-mono text-xs">{b.file}</span> cannot be read: {b.reason}</p>
      {/each}
      {#each groups as group (group.name)}
        <h2 class="bg-card text-muted-foreground sticky top-0 z-10 px-4 pt-4 pb-1.5 text-xs font-medium">{group.name}</h2>
        <ul>
          {#each group.items as n (n.id)}
            <li>
              <button
                id="row-{n.id}"
                onclick={() => select(n.id)}
                aria-current={n.id === selectedId}
                class="hover:bg-muted/60 aria-[current=true]:bg-muted focus-visible:ring-ring flex w-full gap-3 px-4 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset"
              >
                <TypeMark type={n.type} dim={isOld(n)} class="mt-px" />
                <span class="min-w-0 flex-1">
                  <span class={['line-clamp-2 text-sm leading-snug font-medium', isOld(n) && 'text-muted-foreground line-through decoration-1']}>{n.title}</span>
                  <span class="text-muted-foreground mt-0.5 flex flex-wrap gap-x-2 text-xs">
                    <span class="sr-only">{TYPE_NAME[n.type]}.</span>
                    <time datetime={n.updated} class="tabular-nums">{localDay(n.updated)}</time>
                    <span>{n.status !== 'active' ? n.status : n.expired ? 'expired' : age(n.updated)}</span>
                    {#if n.stale && !isOld(n)}<span class="text-stale">{staleText(n)}</span>{/if}
                  </span>
                </span>
              </button>
            </li>
          {/each}
        </ul>
      {/each}
      {#if data && !visible.length}
        <div class="text-muted-foreground space-y-2 p-4 text-sm">
          {#if !notes.length}
            <p class="text-foreground font-medium">No notes yet</p>
            <p>Agents add them while they work, with the memory_save tool. You can also write the first one yourself.</p>
          {:else if found && mode === 'file'}
            <p>An agent opening this file would be shown nothing.</p>
          {:else}
            <p>No notes match.</p>
          {/if}
        </div>
      {/if}
      {#if pastWork.length && type === 'all'}
        <h2 class="text-muted-foreground px-4 pt-6 pb-1.5 text-xs font-medium">Past work, from agent-locks</h2>
        <ul class="text-muted-foreground space-y-1.5 px-4 text-sm">
          {#each pastWork as l (l.id)}<li class="flex gap-3"><time class="shrink-0 text-xs leading-5 tabular-nums">{localDay(l.updated)}</time><span class="min-w-0">{l.title}</span></li>{/each}
        </ul>
      {/if}
      {#if !found && data?.locks.length}
        <h2 class="text-muted-foreground px-4 pt-6 pb-1.5 text-xs font-medium">Being worked on now, from agent-locks</h2>
        <ul class="text-muted-foreground space-y-1.5 px-4 text-sm">
          {#each data.locks as l (l.id)}<li>{l.title} <span class="text-xs">({l.agent ?? 'agent unknown'}, {age(l.updated)})</span></li>{/each}
        </ul>
      {/if}
    </div>
  </section>

  <!-- Note -->
  <main class={['min-h-0 overflow-y-auto', !selected && 'max-md:hidden']}>
    {#if selected}
      <article class="mx-auto max-w-2xl px-5 py-6 md:px-10 md:py-12">
        <Button variant="ghost" size="sm" class="mb-4 -ml-2 md:hidden" onclick={() => select('')}><ArrowLeft />All notes</Button>
        <p class="flex items-center gap-2 text-sm font-medium"><TypeMark type={selected.type} />{TYPE_NAME[selected.type]}</p>
        <h2 class="mt-2 text-2xl leading-tight font-semibold text-balance">{selected.title}</h2>
        <p class="text-muted-foreground mt-2 text-sm">
          {localDay(selected.updated)}, {age(selected.updated)}{selected.author ? `, by ${selected.author}` : ''}{#if localDay(selected.created) !== localDay(selected.updated)}{`. First written ${localDay(selected.created)}`}{/if}{selected.expires ? `. Applies until ${selected.expires}` : ''}
        </p>

        {#if selected.status === 'superseded' && selected.superseded_by}
          <p class="bg-muted mt-5 rounded-md px-3 py-2 text-sm">Replaced by a newer note. <button class="text-primary font-medium underline underline-offset-2" onclick={() => select(selected.superseded_by!)}>Open it</button></p>
        {:else if selected.status === 'retired' || selected.expired}
          <p class="bg-muted mt-5 rounded-md px-3 py-2 text-sm">{selected.expired && selected.status === 'active' ? 'Past its last day.' : 'Retired.'} Agents no longer see it unless they ask for old notes.</p>
        {:else if selected.stale}
          <p class="text-stale mt-5 text-sm">{selected.stale >= 100 ? 'More than 100 commits have' : selected.stale === 1 ? '1 commit has' : `${selected.stale} commits have`} touched its files since. If it still holds, confirm it.</p>
        {/if}

        <div class="mt-6"><Markdown source={bodyParts[0] ?? ''} open={select} /></div>

        <dl class="mt-8 grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 border-t pt-5 text-sm">
          <dt class="text-muted-foreground">Files</dt>
          <dd class="min-w-0 space-y-0.5 font-mono text-[0.82rem] leading-5 break-all">{#each selected.scope as s}<div>{s}</div>{:else}<span class="text-muted-foreground font-sans text-sm">None. Found by search only.</span>{/each}</dd>
          {#if selected.tags.length}<dt class="text-muted-foreground">Tags</dt><dd>{selected.tags.join(', ')}</dd>{/if}
          {#if selected.commit}<dt class="text-muted-foreground">Code at</dt><dd class="font-mono text-[0.82rem] leading-5">{selected.commit}</dd>{/if}
          {#if selected.supersedes}<dt class="text-muted-foreground">Replaces</dt><dd><button class="text-primary text-left underline underline-offset-2" onclick={() => { showOld = true; select(selected.supersedes!); }}>{notes.find((n) => n.id === selected.supersedes)?.title ?? selected.supersedes}</button></dd>{/if}
        </dl>

        <div class="mt-6 flex flex-wrap gap-2">
          {#if selected.status === 'active'}
            <Button variant="outline" onclick={() => change({ confirmed: true })}><Check />Still true</Button>
            <Button variant="outline" onclick={() => edit(selected)}><Pencil />Edit</Button>
            <Button variant="outline" onclick={() => change({ pinned: !selected.pinned })}><Pin />{selected.pinned ? 'Stop showing every session' : 'Show every session'}</Button>
            <Button variant="destructive" onclick={() => (retiring = true)}>Retire</Button>
          {:else}
            <Button variant="outline" onclick={() => change({ status: 'active' })}>Make active again</Button>
          {/if}
        </div>

        {#if bodyParts[1]}
          <div class="text-muted-foreground mt-8 border-t pt-5 text-sm">
            <h3 class="text-foreground mb-2 font-medium">History</h3>
            <ol class="space-y-1">{#each bodyParts[1].trim().split('\n').reverse() as line}<li>{line.replace(/^- /, '')}</li>{/each}</ol>
          </div>
        {/if}
      </article>
    {:else if data}
      <div class="text-muted-foreground mx-auto flex h-full max-w-sm flex-col justify-center gap-3 px-6 text-sm">
        <p class="text-foreground text-base font-medium">{notes.length ? 'Pick a note to read it' : 'This project has no memory yet'}</p>
        <p>To see what an agent is told when it opens a file, switch the search to File and type its path.</p>
        <p>Notes are plain markdown in <span class="font-mono text-xs break-all">{data.store}</span></p>
        <p>Keys: <kbd class="font-mono">/</kbd> search, <kbd class="font-mono">n</kbd> new note, arrows to move.</p>
      </div>
    {/if}
  </main>
</div>

<NoteEditor bind:open={editing} note={editNote} file={mode === 'file' ? query.trim() : ''} saved={(n) => { select(n.id); void load(); }} />

<Dialog.Root bind:open={retiring}>
  <Dialog.Content>
    <Dialog.Header>
      <Dialog.Title>Retire this note?</Dialog.Title>
      <Dialog.Description>Agents stop seeing it. The file stays, and you can make it active again.</Dialog.Description>
    </Dialog.Header>
    <form class="grid gap-4" onsubmit={retire}>
      <div class="grid gap-1.5"><Label for="reason">Why it no longer applies</Label><Input id="reason" bind:value={reason} required maxlength={500} /></div>
      <Dialog.Footer>
        <Button variant="outline" onclick={() => (retiring = false)}>Cancel</Button>
        <Button type="submit" variant="destructive">Retire</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
