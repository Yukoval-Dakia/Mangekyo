/**
 * Pure block-splitting & streaming markdown auto-closure ("remend") helpers.
 * Zero React/DOM dependencies so unit tests and streaming renderers share one source of truth.
 */

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;

/**
 * Splits markdown into alternating [plain, fencedCode, plain, fencedCode, ...] segments,
 * honoring both ``` and ~~~ fences (including an unclosed trailing fence).
 */
function splitByFences(text: string): { parts: string[]; unclosedFence: string | null } {
  const lines = text.split('\n');
  const parts: string[] = [];
  let buf: string[] = [];
  let activeFence: { char: string; len: number } | null = null;

  for (const line of lines) {
    const m = FENCE_OPEN_RE.exec(line);
    if (activeFence === null) {
      if (m) {
        parts.push(buf.join('\n'));
        buf = [line];
        activeFence = { char: m[1]![0]!, len: m[1]!.length };
        continue;
      }
      buf.push(line);
    } else {
      buf.push(line);
      const trimmed = line.trim();
      if (trimmed.startsWith(activeFence.char.repeat(activeFence.len)) && trimmed.replaceAll(activeFence.char, '') === '') {
        parts.push(buf.join('\n'));
        buf = [];
        activeFence = null;
      }
    }
  }
  parts.push(buf.join('\n'));
  return { parts, unclosedFence: activeFence ? activeFence.char.repeat(activeFence.len) : null };
}

/**
 * Auto-closes unclosed markdown & math delimiters while a reply is actively streaming,
 * preventing raw `**`, `` ` ``, `$`, `$$`, or `[text](url` flicker between frames.
 */
export function remendStreamingMarkdown(text: string): string {
  if (!text) return text;
  const { parts: fenceParts, unclosedFence } = splitByFences(text);

  // 1. Unclosed fenced code block (``` or ~~~): close immediately without touching code content.
  if (unclosedFence) {
    return `${text}\n${unclosedFence}`;
  }

  let out = text;
  // Collect non-fenced text and strip complete inline code spans from it.
  const nonFenced: string[] = [];
  for (let i = 0; i < fenceParts.length; i += 2) nonFenced.push(fenceParts[i]!);
  const nonFencedJoined = nonFenced.join('\n');
  const inlineParts = nonFencedJoined.split(/(`[^`\n]+`)/g);
  const plainParts: string[] = [];
  for (let i = 0; i < inlineParts.length; i += 2) plainParts.push(inlineParts[i]!);
  const tail = inlineParts[inlineParts.length - 1] ?? '';

  // 2. Unclosed inline code backtick in trailing non-code segment.
  if (inlineParts.length % 2 === 1 && ((tail.match(/`/g) ?? []).length) % 2 === 1) {
    return `${out}\``;
  }

  const plain = plainParts.join('');
  let plainWithClosedMath = plain;

  // 3. Unclosed display math delimiters.
  if (((plain.match(/\$\$/g) ?? []).length) % 2 === 1) {
    out += '\n$$';
    plainWithClosedMath += '\n$$';
  }
  if ((plain.match(/\\\[/g) ?? []).length > (plain.match(/\\\]/g) ?? []).length) {
    out += '\\]';
    plainWithClosedMath += '\\]';
  }
  if ((plain.match(/\\\(/g) ?? []).length > (plain.match(/\\\)/g) ?? []).length) {
    out += '\\)';
    plainWithClosedMath += '\\)';
  }

  // 4. Unclosed single inline `$` math delimiter (excluding `$$` and `\$`).
  // Close inline `$` BEFORE checking `**`/`*` so math expressions like `$a ** b` never get trailing `**`.
  const withoutDisplayMath = plainWithClosedMath.replace(/\$\$[\s\S]*?(?:\$\$|$)/g, '').replace(/\\\$/g, '');
  let closedInlineMath = false;
  if (((withoutDisplayMath.match(/\$/g) ?? []).length) % 2 === 1) {
    out += '$';
    closedInlineMath = true;
  }

  // 5. Unclosed markdown link `[text](url` at tail (only when not inside math).
  if (!closedInlineMath && /\[[^\]\n]+\]\([^)\n]*$/.test(tail)) {
    out += ')';
  }

  // 6. Unclosed emphasis (`**` bold, then `*` italic) outside code and ALL math (including newly closed inline `$`).
  const mathStripped = (closedInlineMath ? `${withoutDisplayMath}$` : withoutDisplayMath)
    .replace(/\$[^$\n]*\$/g, '')
    .replace(/\\\[[\s\S]*?\\\]/g, '')
    .replace(/\\\([^\n]*?\\\)/g, '');
  const boldCount = (mathStripped.match(/\*\*/g) ?? []).length;
  if (boldCount % 2 === 1) {
    out += '**';
  } else {
    const withoutBoldAndBullets = mathStripped
      .replace(/\*\*/g, '')
      .replace(/^\s*\*\s+/gm, '')
      .replace(/\\\*/g, '');
    const italicCount = (withoutBoldAndBullets.match(/\*/g) ?? []).length;
    if (italicCount % 2 === 1 && /\*[^\s*][^*\n]*$/.test(withoutBoldAndBullets)) {
      out += '*';
    }
  }

  return out;
}

/**
 * Splits markdown into stable top-level blocks on blank lines while keeping
 * fenced code blocks and multi-line `$$...$$` display math intact.
 */
export function splitMarkdownBlocks(source: string): string[] {
  if (!source) return [];
  const lines = source.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence: { char: string; len: number } | null = null;
  let inDisplayMath = false;

  const flush = () => {
    const joined = current.join('\n').trim();
    if (joined) blocks.push(joined);
    current = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inDisplayMath) {
      const fenceMatch = FENCE_OPEN_RE.exec(line);
      if (fenceMatch) {
        const char = fenceMatch[1]![0]!;
        const len = fenceMatch[1]!.length;
        if (inFence === null) inFence = { char, len };
        else if (inFence.char === char && trimmed.startsWith(char.repeat(inFence.len)) && trimmed.replaceAll(char, '') === '') inFence = null;
        current.push(line);
        continue;
      }
    }
    if (inFence === null && trimmed.startsWith('$$')) {
      const count = (trimmed.match(/\$\$/g) ?? []).length;
      if (count === 1) inDisplayMath = !inDisplayMath;
      current.push(line);
      continue;
    }
    if (inFence === null && !inDisplayMath && trimmed === '') {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return blocks;
}
