import {
  canonicalJsonString, commandId, isRecord, listLiveFactRows, readObjectCatalog, readRecordedCommand,
  type DbTransaction, type Json, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import projectFact from '@mangekyo/module-content/facts/critique-project';
import habitFact from '@mangekyo/module-content/facts/voice-habit';
import {
  applyStudioProjectAction, isUnchangedDraftSubmission, studioProjectId, voiceHabitId,
} from '@mangekyo/module-content/views/critique-project';
import { isProcessTracePurposeAllowed } from '@mangekyo/module-activity/views/process-trace-asset';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { RequestError, stableId, studioModule } from '../core/identity.ts';
import type { LearnerHost } from '../core/learner-host.ts';
import { propose_revision } from '../core/propose-revision.ts';

export async function readProjects(tx: ReadTransaction, id?: string) {
  // A historical effect has no revocable fact identity. Never use one to fill a missing or erased head.
  const rows = id
    ? await listLiveFactRows(tx, { types: [projectFact.type], purpose: 'teaching', ids: [studioProjectId(id)] })
    : await readObjectCatalog(tx, { types: [projectFact.type], purpose: 'teaching' });
  const projects = new Map<string, ReturnType<typeof projectFact.schema.parse> & { rev: number }>();
  for (const row of rows) {
    if (!isProcessTracePurposeAllowed(row.purpose)) continue;
    const project = projectFact.schema.parse(row.data);
    projects.set(project.id, { ...project, rev: row.currentRev });
  }
  return projects;
}

export async function readHabits(tx: ReadTransaction, projects: ReadonlyMap<string, unknown>) {
  const rows = await readObjectCatalog(tx, { types: [habitFact.type], purpose: 'storage' });
  return rows.flatMap(row => {
    const data = habitFact.schema.parse(row.data);
    return data.evidenceProjectIds.every(id => projects.has(id)) ? [{ ...data, rev: row.currentRev }] : [];
  });
}

const conflict = () => new RequestError(409, '作品或表达习气已变更，请刷新后重试。', 'revision_conflict');

// Keep transport fields and unused request payloads out of the command history.
function projectPatch(action: Record<string, unknown>, id: string) {
  const fields: Record<string, string[]> = {
    create: ['title', 'kind', 'goal', 'constraints', 'audience'],
    lock_spine: ['thesisOrGoal', 'structureNodes', 'counterTensions'],
    draft: ['body'],
    critique: ['layer', 'annotations', 'critiqueSource'],
    specimen: ['specimen'], lens: ['lens'], portfolio: [],
  };
  const op = String(action.op);
  if (!Object.hasOwn(fields, op)) throw new RequestError(400, '请选择有效的作品操作。');
  return { id, op, ...Object.fromEntries(fields[op]!.filter(k => action[k] !== undefined).map(k => [k, action[k]])) };
}

export async function saveStudioAction(
  host: LearnerHost, tx: DbTransaction, raw: Record<string, unknown>, action: Record<string, unknown>, now: string,
  reviewedRev?: number,
) {
  const habit = action.op === 'voice_habit';
  const request = typeof raw.requestId === 'string' && raw.requestId.trim();
  const name = typeof action.id === 'string' && action.id.trim() || stableId(
    habit ? 'habit' : 'studio-proj', request || now, String(action.title ?? ''),
  );
  const id = habit ? voiceHabitId(name) : studioProjectId(name);
  const type = habit ? 'content.saveVoiceHabit' : 'content.editStudioProject';
  const purpose = habit ? 'storage' : 'teaching';
  const live = async () => (await listLiveFactRows(tx, {
    ids: [id], types: [habit ? habitFact.type : projectFact.type], purpose,
  }))[0];
  const current = await live();
  if (current && !habit && !isProcessTracePurposeAllowed(current.purpose)) throw conflict();
  const rev = current?.currentRev ?? 0;
  const key = commandId(stableId(type, request || stableId(id, String(rev), now)));
  const digest = stableId('studio-action', canonicalJsonString(raw));
  const prior = request && await readRecordedCommand(tx, key);
  if (prior) {
    const stored = isRecord(prior.input) && prior.input.input;
    if (!isRecord(stored) || stored.digest !== digest || prior.state !== 'done' || !current) throw conflict();
  } else {
    if ((raw.expectedRev !== undefined && raw.expectedRev !== rev) ||
        (reviewedRev !== undefined && reviewedRev !== rev)) throw conflict();
    if (action.op === 'create' && current) throw conflict();
    if (!habit && action.op !== 'create' && !current) throw new RequestError(400, '未找到目标作品。');
    const patch = habit ? { data: {
      id: name, trait: action.trait, guardrailNote: action.guardrailNote,
      evidenceProjectIds: action.evidenceProjectIds, observedAt: now,
    } } : { action: projectPatch(action, name), now };
    if (!habit && action.op === 'draft' && current) {
      if (typeof action.body !== 'string') throw new RequestError(400, '作品草稿无效。');
      const currentProject = projectFact.schema.parse(current.data);
      const nextProject = applyStudioProjectAction(currentProject, patch.action!, now, name);
      if (nextProject === currentProject && isUnchangedDraftSubmission(currentProject, action.body)) {
        return { project: { ...currentProject, rev: current.currentRev }, unchanged: true as const };
      }
    }
    const handle = host.boundHandler([await studioModule('content')], createStudioCommandHooks(), tx);
    const result = await propose_revision(handle, {
      actor: 'learner', type, id: key, purpose, input: { id, expectedRev: rev, digest, ...patch } as Json,
    });
    if (result.autonomy !== 'green') throw conflict();
  }
  const row = await live();
  if (!row) throw conflict();
  if (habit) {
    const data = habitFact.schema.parse(row.data);
    const projects = await readProjects(tx);
    if (!data.evidenceProjectIds.every(id => projects.has(id))) throw conflict();
    return { habit: { ...data, rev: row.currentRev }, undo_token: key };
  }
  return { project: { ...projectFact.schema.parse(row.data), rev: row.currentRev }, undo_token: key };
}
