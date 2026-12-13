import { useState } from 'react';
import type { Body } from './contract';

const sourceOf = (body?: Body) => body?.kind === 'mkx' ? body.source : '';

// Keep memory bounded even for 16 KiB of short lines. Common lines anchor the next changed range.
function lineDiff(before: string, after: string) {
  const left = before ? before.split(/\r?\n/) : [];
  const right = after ? after.split(/\r?\n/) : [];
  const positions = new Map<string, number[]>();
  for (let j = right.length - 1; j >= 0; j--) {
    const line = right[j]!;
    if (!positions.has(line)) positions.set(line, []);
    positions.get(line)!.push(j);
  }
  const lines = [];
  let j = 0;
  for (const [i, line] of left.entries()) {
    const matches = positions.get(line);
    while (matches?.length && matches.at(-1)! < j) matches.pop();
    const next = matches?.pop();
    if (next === undefined) {
      lines.push(<del key={'old' + i}>− {line}{'\n'}</del>);
      continue;
    }
    for (; j < next; j++) lines.push(<ins key={j}>+ {right[j]}{'\n'}</ins>);
    lines.push(<span key={j}>  {line}{'\n'}</span>);
    j++;
  }
  for (; j < right.length; j++) lines.push(<ins key={j}>+ {right[j]}{'\n'}</ins>);
  return lines;
}

export function DiagramDiff({ before, after }: { before: Body | undefined; after: Body | undefined }) {
  const [open, setOpen] = useState(false);
  const oldSource = sourceOf(before);
  const newSource = sourceOf(after);
  if (oldSource === newSource) return null;
  return (
    <details className="proposal-source" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>逐行对照图解源码</summary>
      {open && <pre><code>{lineDiff(oldSource, newSource)}</code></pre>}
    </details>
  );
}
