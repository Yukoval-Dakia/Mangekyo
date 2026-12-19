import { factId } from '@mangekyo/kernel';
import { workspaceEntryBasis, workspaceEntryFields } from '../../facts/workspace/entry.ts';
import { turnResearchPurpose } from '../../views/turn-values.ts';
import { workbookResearchPurpose } from '../../views/workbook-values.ts';
import { positiveRevision, recordParser } from '../../views/validation.ts';
import { WorkspaceInputError } from '../../views/workspace-entry-values.ts';

const err = (msg: string) => () => new WorkspaceInputError(msg);
const record = recordParser(err('工作区条目格式无效。'));
const revision = (value: unknown) => positiveRevision(value, err('条目版本无效。'));

export function saveWorkspaceEntryInput(input: unknown) {
  const value = record(input);
  if (typeof value.id !== 'string') throw new WorkspaceInputError('工作区条目标识无效。');
  const id = factId(value.id);
  const expectedRev = value.expectedRev === undefined ? undefined : revision(value.expectedRev);
  const entry = workspaceEntryFields(value.entry);
  if (entry.links.includes(id)) throw new WorkspaceInputError('链接不能指向条目自身。');
  const basis = workspaceEntryBasis(value.basis);
  if (basis.some(item => item.id === id)) throw new WorkspaceInputError('依据不能指向条目自身。');
  if (value.purpose !== undefined && value.purpose !== 'storage' && value.purpose !== 'teaching') {
    throw new WorkspaceInputError('工作区条目用途无效。');
  }
  return {
    id, entry, basis,
    ...(expectedRev === undefined ? {} : { expectedRev }),
    ...(value.purpose === 'storage' || value.purpose === 'teaching' ? { purpose: value.purpose } : {}),
  };
}

export function setWorkspaceTeachingInput(input: unknown) {
  const value = record(input);
  if (typeof value.id !== 'string') throw new WorkspaceInputError('工作区条目标识无效。');
  if (typeof value.enabled !== 'boolean') throw new WorkspaceInputError('教学用途开关无效。');
  if (value.purpose !== undefined && value.purpose !== 'teaching' && value.purpose !== turnResearchPurpose) {
    throw new WorkspaceInputError('记录用途无效。');
  }
  const parsed = {
    id: factId(value.id), expectedRev: revision(value.expectedRev), enabled: value.enabled,
    rebindConcept: value.rebindConcept === true,
    ...(value.purpose === turnResearchPurpose ? { purpose: value.purpose } : {}),
  };
  const use = 'use' in value ? value.use : parsed.purpose ?? 'teaching';
  if (parsed.purpose && parsed.purpose !== use) throw new Error('用途不一致。');
  if (use !== 'teaching' && use !== workbookResearchPurpose) throw new Error('用途无效。');
  if (!('intakeId' in value)) return { ...parsed, use };
  if (typeof value.intakeId !== 'string') throw new Error('交入记录标识无效。');
  return { ...parsed, use, intakeId: factId(value.intakeId) };
}
