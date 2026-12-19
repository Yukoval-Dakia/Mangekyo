import { parseTextbookBasis } from '@mangekyo/module-content/views/asset-contract';
import { resolveMisconceptionParent } from '@mangekyo/module-content/views/misconception-source';
import { currentIntakeBasis } from '@mangekyo/module-content/views/intake-question-bank';
import {
  defineCommand, factId, isFactNotFound, isFactUneditedCompanionDraft, readable,
  type FactSnapshot, type FactWrite, type FactId,
} from '@mangekyo/kernel';
import { appendMisconception, contributionId, contributions, misconceptionType } from '../views/misconception.ts';
import { arr, rec, str } from '../views/mastery.ts';
import { witness } from '../views/memory-evidence.ts';
import {
  contributionPattern, effectiveMisconceptionPatternPurposes, isMisconceptionFactHeld, mergePatternSources,
  misconceptionPatternId,
  misconceptionPatternType, parseMisconceptionPattern, resolveMisconceptionPattern, samePurposeSet,
  type MisconceptionPatternSource,
} from '../views/misconception-pattern.ts';

type Row = ReturnType<typeof contributions>[number] & { patternId: FactId; turnUses?: readonly string[] };
type Bucket = {
  conceptId: FactId; patternKey: string; errorStage?: ReturnType<typeof contributionPattern>['errorStage'];
  entries: MisconceptionPatternSource[]; purpose: Set<string>;
};

export default defineCommand({
  type: appendMisconception, destructive: false,
  schema: { parse: input => ({ ...witness(input), turnUses: arr(rec(input).turnUses).map(str) }) },
  async write({ read }, ref): Promise<readonly FactWrite[]> {
    const source = await read.fact(ref.id, { mode: 'following' });
    if (source.ref.rev !== ref.rev || source.accessEpoch !== ref.accessEpoch) throw new Error('错因来源已经变化。');
    // A submitted workbook is immutable. Further grants only align pattern purpose; no new pointer.
    if (source.type === 'activity.workbookAttempt' && source.ref.rev !== 1) {
      const targets = new Map<string, FactId>();
      for (const row of contributions(source)) {
        const cause = contributionPattern(source, undefined, row);
        const baseId = misconceptionPatternId(row.conceptId, cause.patternKey);
        targets.set(baseId, baseId);
        const canonical = await resolveMisconceptionPattern(read, baseId);
        if (canonical?.pattern.conceptId === row.conceptId) targets.set(canonical.id, canonical.id);
      }
      const writes: FactWrite[] = [];
      for (const id of targets.values()) {
        const current = await readable(() => read.fact(id, { mode: 'following' }));
        if (!current || current.type !== misconceptionPatternType) continue;
        const pattern = parseMisconceptionPattern(current.value);
        if (pattern.withdrawn || pattern.mergedIntoId !== null || await isMisconceptionFactHeld(read, id)) continue;
        if (!await isFactUneditedCompanionDraft(read, id)) continue;
        const purpose = await effectiveMisconceptionPatternPurposes(read, pattern.conceptId, pattern.sourceRefs);
        if (samePurposeSet(current.purpose, purpose)) continue;
        writes.push({ kind: 'set_purpose', id, expectedRev: current.ref.rev, purpose });
      }
      return writes;
    }
    const parentResult = await resolveMisconceptionParent(read, source.type, source);
    if (!parentResult.ok) return [];
    const parent = parentResult.parent;
    const attempt = source.type === 'activity.workbookAttempt' ? source : parent;
    const questions = arr(rec(rec(attempt?.value).paper).questions).map(rec);
    const dialogue = source.type === 'activity.studyTurn';
    const uses = [];
    for (const use of ['teaching', 'background-research']) {
      if (dialogue && !ref.turnUses.includes(use)) continue;
      const options = { mode: 'following' as const, requirePurpose: use };
      if (!await readable(() => read.fact(source.ref.id, options))) continue;
      if (parent && !await readable(() => read.fact(parent.ref.id, options))) continue;
      uses.push(use);
    }
    if (dialogue && !uses.length) return [];
    const rows: { data: Row; purpose: string[]; entry: MisconceptionPatternSource }[] = [];
    const basisSources = new Set<string>();
    const patterns = new Map<string, Bucket>();
    for (const row of contributions(source, parent)) {
      const granted = [];
      for (const use of uses) {
        if (await readable(() => read.fact(row.conceptId, { mode: 'following', requirePurpose: use }))) granted.push(use);
      }
      if (dialogue && !granted.length) continue;
      const basis = questions.find(q => q.id === row.itemId)?.intakeBasis;
      if (basis) {
        const witnesses = parseTextbookBasis(basis);
        if (!await currentIntakeBasis(read, witnesses)) continue;
        for (const { id } of witnesses) basisSources.add(id);
      }
      const cause = contributionPattern(source, parent, row);
      const patternId = misconceptionPatternId(row.conceptId, cause.patternKey);
      const purpose = ['storage', ...granted];
      const entry = {
        ...row.source, origin: row.origin, itemId: row.itemId,
        ...(dialogue ? { turnUses: ref.turnUses } : {}),
      };
      rows.push({ data: { ...row, patternId, ...(dialogue ? { turnUses: ref.turnUses } : {}) }, purpose, entry });
      const key = patternId;
      const bucket = patterns.get(key) ?? {
        conceptId: row.conceptId, patternKey: cause.patternKey,
        ...(cause.errorStage ? { errorStage: cause.errorStage } : {}), entries: [], purpose: new Set<string>(),
      };
      bucket.entries.push(entry);
      for (const use of purpose) bucket.purpose.add(use);
      patterns.set(key, bucket);
    }
    if (!rows.length) return [];
    const resolvedIds = new Map<string, FactId | undefined>();
    const targets = new Map<FactId, {
      conceptId: FactId; patternKey: string; errorStage?: Bucket['errorStage']; entries: MisconceptionPatternSource[];
      purpose: Set<string>; snapshot?: FactSnapshot; pattern?: ReturnType<typeof parseMisconceptionPattern>;
    }>();
    for (const [key, bucket] of patterns) {
      const canonical = await resolveMisconceptionPattern(read, factId(key));
      let patternId = factId(key), snapshot = canonical?.snapshot, pattern = canonical?.pattern;
      if (!canonical) {
        const existing = await readable(() => read.fact(factId(key), { mode: 'following' })).catch(error => {
          if (!isFactNotFound(error)) throw error;
          return undefined;
        });
        if (existing) {
          if (existing.type !== misconceptionPatternType) throw new Error('错因模式类型不符。');
          const parsed = parseMisconceptionPattern(existing.value);
          if (parsed.withdrawn || parsed.mergedIntoId !== null) continue;
          patternId = existing.ref.id;
          snapshot = existing;
          pattern = parsed;
        }
      } else if (canonical.id !== factId(key)) {
        patternId = canonical.id;
      }
      if (pattern && pattern.conceptId !== bucket.conceptId) continue;
      resolvedIds.set(key, patternId);
      const target = targets.get(patternId) ?? {
        conceptId: bucket.conceptId, patternKey: bucket.patternKey,
        ...(bucket.errorStage ? { errorStage: bucket.errorStage } : {}), entries: [], purpose: new Set<string>(),
      };
      if (pattern && snapshot) { target.snapshot = snapshot; target.pattern = pattern; }
      target.entries.push(...bucket.entries);
      for (const use of bucket.purpose) target.purpose.add(use);
      targets.set(patternId, target);
    }
    const patternWrites: FactWrite[] = [];
    for (const [patternId, target] of targets) {
      if (target.pattern && target.snapshot) {
        const merged = mergePatternSources(target.pattern, target.entries);
        if (!await isFactUneditedCompanionDraft(read, patternId)) continue;
        if (merged.changed) {
          patternWrites.push({
            kind: 'revise', id: patternId, expectedRev: target.snapshot.ref.rev, data: merged.pattern,
          });
        } else {
          const purpose = await effectiveMisconceptionPatternPurposes(read, target.conceptId, merged.pattern.sourceRefs);
          if (!samePurposeSet(target.snapshot.purpose, purpose)) patternWrites.push({
            kind: 'set_purpose', id: patternId, expectedRev: target.snapshot.ref.rev, purpose,
          });
        }
      } else {
        const purpose = await effectiveMisconceptionPatternPurposes(read, target.conceptId, target.entries);
        patternWrites.push({
          kind: 'create', id: patternId, factType: misconceptionPatternType,
          data: {
            conceptId: target.conceptId, patternKey: target.patternKey,
            ...(target.errorStage ? { errorStage: target.errorStage } : {}),
            sourceRefs: target.entries, mergedIntoId: null, withdrawn: false,
          },
          purpose,
        });
      }
    }
    const writes: FactWrite[] = [];
    for (const { data, purpose } of rows) {
      const resolved = resolvedIds.get(data.patternId);
      if (resolved === undefined) continue;
      const id = contributionId(data);
      if (await readable(() => read.fact(id, { mode: 'following' }))) continue;
      writes.push({
        kind: 'create', id, factType: misconceptionType, data: { ...data, patternId: resolved }, purpose,
      });
    }
    if (!writes.length) return [];
    const heldTargets = [source.ref.id, parent?.ref.id, ...rows.map(r => r.data.conceptId), ...basisSources,
      ...patterns.keys(), ...resolvedIds.values(), ...patternWrites.map(write => write.id)];
    for (const target of heldTargets) {
      if (target && await isMisconceptionFactHeld(read, factId(target))) return [];
    }
    return [...patternWrites, ...writes];
  },
});
