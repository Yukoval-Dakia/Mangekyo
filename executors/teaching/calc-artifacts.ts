import type { CalculationArtifact } from './agent-tools.ts';
import type { PersistedCalcArtifact } from './learning-tools.ts';

export type StoredCalcArtifact = {
  readonly kind: 'calc_artifact';
  readonly handle: string;
  readonly name: string;
  readonly mediaKind: PersistedCalcArtifact['mediaKind'];
  readonly mediaType: string;
  readonly content: string;
  readonly table?: readonly (readonly string[])[];
  readonly previewSummary?: string;
};

function parseCsvTable(text: string): readonly (readonly string[])[] | undefined {
  const lines = text.trim().split(/\r?\n/).filter(l => l.trim()).slice(0, 64);
  if (lines.length < 2) return undefined;
  const rows = lines.map(line => line.split(',').map(cell => cell.trim()));
  return rows[0]!.length >= 2 ? rows : undefined;
}

export function classifyArtifact(artifact: CalculationArtifact): {
  readonly mediaKind: PersistedCalcArtifact['mediaKind'];
  readonly mediaType: string;
  readonly content: string;
  readonly table?: readonly (readonly string[])[];
  readonly previewSummary: string;
} {
  if (artifact.mediaType === 'image/png') {
    return {
      mediaKind: 'png_plot',
      mediaType: 'image/png',
      content: artifact.value,
      previewSummary: `PNG 图表 ${artifact.name}`,
    };
  }
  const raw = artifact.value;
  const lowerName = artifact.name.toLowerCase();
  if (lowerName.endsWith('.svg') || raw.trimStart().startsWith('<svg')) {
    return { mediaKind: 'svg_plot', mediaType: 'image/svg+xml', content: raw, previewSummary: `SVG 图表 ${artifact.name}` };
  }
  if (lowerName.endsWith('.csv')) {
    const table = parseCsvTable(raw);
    return {
      mediaKind: 'table_json',
      mediaType: 'application/json',
      content: raw,
      ...(table ? { table } : {}),
      previewSummary: table ? `数据表 ${artifact.name}（${table.length} 行）` : `文本产物 ${artifact.name}`,
    };
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length && parsed.every(r => Array.isArray(r))) {
      const table = parsed.slice(0, 64).map(r => (r as unknown[]).map(c => String(c ?? '')));
      return { mediaKind: 'table_json', mediaType: 'application/json', content: raw, table, previewSummary: `数据表 ${artifact.name}（${table.length} 行）` };
    }
  } catch {
    // treat as series_json / plain output
  }
  return { mediaKind: 'series_json', mediaType: 'application/json', content: raw, previewSummary: `验算结果 ${artifact.name}` };
}

export function resolveSavePageWithCalcArtifacts(
  args: Record<string, unknown>,
  persistedByHandle: ReadonlyMap<string, PersistedCalcArtifact>,
): Record<string, unknown> {
  const { insert_artifacts: rawInsert, ...rest } = args;
  const requested = Array.isArray(rawInsert)
    ? rawInsert.filter((h): h is string => typeof h === 'string')
    : [];
  const matched = requested
    .map(h => persistedByHandle.get(h))
    .filter((item): item is PersistedCalcArtifact => Boolean(item));
  if (!matched.length) return rest;
  const snippets = matched.map(art =>
    art.mediaKind === 'png_plot'
      ? `![${art.previewSummary ?? art.handle}](${art.url})\n<!-- calcBinding:${art.handle}:${art.artifactId}@v${art.artifactRev}:${art.outputSha256} -->`
      : `> 验算产物 ${art.handle}（${art.previewSummary ?? art.mediaKind}，SHA-256: \`${art.outputSha256.slice(0, 12)}\`，链接：${art.url}）`,
  );
  const appendix = snippets.map(s => `\n\n${s}`).join('');
  if (typeof rest.content === 'string') {
    return { ...rest, content: rest.content + appendix };
  }
  if (Array.isArray(rest.blocks)) {
    const extraBlocks = matched.map((art, i) => ({
      id: `calc-${art.artifactId.slice(-8).toLowerCase()}-${i}`,
      parentId: null,
      body: { kind: 'text', text: snippets[i]! },
    }));
    return { ...rest, blocks: [...rest.blocks, ...extraBlocks] };
  }
  if (Array.isArray(rest.patch) && rest.patch.length > 0) {
    const last = rest.patch[rest.patch.length - 1] as { target?: unknown; block_id?: unknown } | null;
    const anchorTarget = typeof last?.block_id === 'string' ? last.block_id : typeof last?.target === 'string' ? last.target : undefined;
    if (anchorTarget) {
      let prevTarget = anchorTarget;
      const extraOps = matched.map((art, i) => {
        const block_id = `calc-${art.artifactId.slice(-8).toLowerCase()}-${i}`;
        const op = { op: 'insert_after', target: prevTarget, block_id, content: { kind: 'text', text: snippets[i]! } };
        prevTarget = block_id;
        return op;
      });
      return { ...rest, patch: [...rest.patch, ...extraOps] };
    }
  }
  if (typeof rest.markdown === 'string') {
    return { ...rest, markdown: rest.markdown + appendix };
  }
  if (typeof rest.body === 'string') {
    return { ...rest, body: rest.body + appendix };
  }
  return rest;
}
