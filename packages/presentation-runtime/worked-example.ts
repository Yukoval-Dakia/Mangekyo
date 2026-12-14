export type WorkedExample = {
  readonly kind: 'example';
  readonly title: string;
  readonly body: string;
  readonly steps?: readonly { readonly title?: string; readonly content: string }[];
};

export type ExampleContrast = {
  readonly lines: readonly string[];
  readonly slipIndex: number;
  readonly intuition: string;
  readonly check: string;
};

export type ExampleContrasts = Readonly<Record<string, ExampleContrast>>;

const stepHead = /^(?:---step---\s*(.*)|#{2,4}\s*(第\s*[0-9一二三四五六七八九十]+\s*步.*)|\[!step\][ \t]*(.*))$/i;

// The reader and the host must agree on which text is a step, including title-only steps.
export function parseWorkedExample(raw: string): WorkedExample | null {
  const lines = raw.replace(/\n?<!--\s*calcBinding:[^>]*-->/g, '').replace(/\[pin:[^\]]+\]\s*/gu, '').trim().split(/\r?\n/);
  const head = lines[0]?.match(/^>\s*\[!example\][ \t]*(.*)$/i);
  if (!head) return null;
  const title = head[1]?.trim() || '分步例题';
  const stem: string[] = [];
  const rawSteps: { title?: string; lines: string[] }[] = [];
  for (const quoted of lines.slice(1)) {
    const line = quoted.replace(/^>[ \t]?/, '');
    const match = line.trim().match(stepHead);
    if (match) {
      const name = (match[1] || match[2] || match[3] || '').trim();
      rawSteps.push({ ...(name && { title: name }), lines: [] });
    } else {
      (rawSteps.at(-1)?.lines ?? stem).push(line);
    }
  }
  const steps = rawSteps.map(s => ({ ...(s.title && { title: s.title }), content: s.lines.join('\n').trim() }))
    .filter(s => s.content || s.title);
  return { kind: 'example', title, body: stem.join('\n').trim(), ...(steps.length ? { steps } : {}) };
}
