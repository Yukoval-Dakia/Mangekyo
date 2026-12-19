import type { Db } from '@mangekyo/kernel/host-api';
import { parseAsset } from '@mangekyo/module-content/views/asset-contract';

export type StoredFact = {
  id: string; type: string; rev: number; retracted?: boolean; purpose?: string[]; data: Record<string, unknown>;
};
export const FORBIDDEN = ['expected', 'gradingKey', 'rubric', 'solution', 'assessment_contract', 'masterFirst30s'] as const;
export const Q_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
export const TB_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
export const REV_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
export const ARCH_TB_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
export const PHANTOM_TB_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
export const LIVE_BASIS_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
export const VALID_TB_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
export const MERGED_CONCEPT_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
export const CAPTURE_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
export const ENTRY_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
export const NOTE_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB5';

export const stored = (id: string, type: string, data: StoredFact['data'], rev = 1): StoredFact => ({
  id, type, rev, data,
});
export const textBlock = (id: string, parentId: string | null, text: string) => ({
  id, parentId, body: { kind: 'text', text },
});
export const stem = (text: string) => textBlock('stem', null, text);
export const privateBlocks = (parentId: string | null, childId: string) => [
  textBlock('solution', parentId, '秘密答案'),
  textBlock(childId, 'solution', '秘密详解'),
];
export const question = (
  title: string, promptBlockId: string, blocks: ReturnType<typeof textBlock>[], extra: Record<string, unknown> = {},
) => stored(Q_ID, 'content.asset', parseAsset({ kind: 'question', title, promptBlockId, blocks, ...extra }));

export function fakeDb(facts: readonly StoredFact[], observe?: (params: readonly unknown[]) => void): Db {
  const byId = new Map(facts.map(f => [f.id, f]));
  const row = (f: StoredFact) => ({
    id: f.id, type: f.type, current_rev: f.rev, access_epoch: '1', purpose: f.purpose ?? ['all'],
    retracted_rev: f.retracted ? f.rev : null, rev: f.rev, kind: 'value',
    revision_purpose: f.purpose ?? ['all'], data: f.data, equivalent_rev: f.rev,
  });
  const snapshot: Db['snapshot'] = async ({ learner }, run) => run({
    learner,
    query: async (sql: string, params: readonly unknown[] = []) => {
      observe?.(params);
      if (sql.includes('SELECT f.id FROM facts')) {
        const types = new Set(params[1] as string[]);
        const needle = sql.includes('jsonb_path_query') ? String(params[3]) : '';
        return { rows: facts.filter(f => !f.retracted && types.has(f.type) &&
          (!needle || JSON.stringify(f.data).toLowerCase().includes(needle))).map(f => ({ id: f.id })) };
      }
      if (sql.includes('f.id=ANY($2')) {
        const ids = params[1] as string[];
        return { rows: ids.map(id => byId.get(id)).filter((f): f is StoredFact => Boolean(f)).map(row) };
      }
      const hit = byId.get(String(params[1] ?? ''));
      return { rows: hit ? [row(hit)] : [] };
    },
  } as unknown as Parameters<typeof run>[0]);
  return { snapshot } as unknown as Db;
}
