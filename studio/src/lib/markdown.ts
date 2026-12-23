/** Just enough markdown for notes. It produces plain data that Svelte renders, so a note can never inject HTML. */
export type Inline = { kind: 'text' | 'code' | 'bold' | 'italic'; text: string } | { kind: 'link'; text: string; href: string } | { kind: 'note'; text: string };
export type Block =
  | { kind: 'p' | 'quote'; inline: Inline[] }
  | { kind: 'h'; inline: Inline[] }
  | { kind: 'code'; text: string }
  | { kind: 'list'; ordered: boolean; items: { inline: Inline[]; done?: boolean }[] };

const INLINE = /`([^`]+)`|\*\*(.+?)\*\*|(?<![\w*])\*([^*\s][^*]*)\*|\[\[([\w-]+)\]\]|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>)]+[^\s<>).,;:])/g;

export function inline(text: string): Inline[] {
  const out: Inline[] = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > at) out.push({ kind: 'text', text: text.slice(at, m.index) });
    if (m[1]) out.push({ kind: 'code', text: m[1] });
    else if (m[2]) out.push({ kind: 'bold', text: m[2].replace(/`/g, '') });
    else if (m[3]) out.push({ kind: 'italic', text: m[3] });
    else if (m[4]) out.push({ kind: 'note', text: m[4] });
    else if (m[5]) out.push({ kind: 'link', text: m[5], href: m[6]! });
    else out.push({ kind: 'link', text: m[7]!, href: m[7]! });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push({ kind: 'text', text: text.slice(at) });
  return out;
}

export function blocks(source: string): Block[] {
  const out: Block[] = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
    } else if (/^\s*```/.test(line)) {
      const code: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]!); i++) code.push(lines[i]!);
      i++;
      out.push({ kind: 'code', text: code.join('\n') });
    } else if (/^#{1,6} /.test(line)) {
      out.push({ kind: 'h', inline: inline(line.replace(/^#+ /, '')) });
      i++;
    } else if (/^\s*(?:[-*]|\d+\.) /.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items: { inline: Inline[]; done?: boolean }[] = [];
      while (i < lines.length && lines[i]!.trim()) {
        const item = /^\s*(?:[-*]|\d+\.) (?:\[([ xX])\] )?(.*)$/.exec(lines[i]!);
        if (item) items.push({ inline: inline(item[2]!), done: item[1] === undefined ? undefined : item[1] !== ' ' });
        else items.at(-1)!.inline.push(...inline(` ${lines[i]!.trim()}`));
        i++;
      }
      out.push({ kind: 'list', ordered, items });
    } else {
      const quote = line.startsWith('>');
      const text: string[] = [];
      while (i < lines.length && lines[i]!.trim() && !/^(?:\s*```|#{1,6} |\s*(?:[-*]|\d+\.) )/.test(lines[i]!)) text.push(lines[i++]!.replace(/^> ?/, ''));
      out.push({ kind: quote ? 'quote' : 'p', inline: inline(text.join(' ')) });
    }
  }
  return out;
}
