import {
  commandId, factId, isFactUnavailable, isRecord, readFactCommandBirth, readFactOrigin, revisionsOnlyChangeGrants,
  type FactId, type FactSnapshot, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { sameWorkbookDraft } from '@mangekyo/module-activity/views/workbook-assessment-values';
import { saveWorkbookPaperCommand, workbookDraft, type WorkbookPaper } from '@mangekyo/module-activity/views/workbook-values';
import { confirmedAnswer } from '@mangekyo/module-activity/views/captured-paper-grade';
import { tryOr } from '@mangekyo/module-activity/views/validation';
import { intakeDocument, intakeFactType, materialType } from '@mangekyo/module-capture/views/intake-document';
import {
  AssetBasisError, checkSharedMaterialProvenance, questionAsset, questionPrompt, sameJsonValue,
} from '@mangekyo/module-content/views/asset-contract';
import { intakeAnswerReferenceId } from '@mangekyo/module-content/views/intake-answer-reference';
import {
  assetType, confirmIntakeQuestionsCommand, intakeSharedId, intakePartEdgeId,
  intakeQuestionFullPrompt, intakeQuestionId, parseConfirmIntakeQuestions,
} from '@mangekyo/module-content/views/intake-question-bank';
import { knowledgeEdgeType, parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { hasPurpose } from '@mangekyo/module-content/views/parse';
import { readQuestionState } from '@mangekyo/module-content/views/question-state';
import { intakeIdFor, parseRequest, RequestError, stableId, storageRead, type IntakePaperDraft, type studioHost } from '../core/index.ts';
import { questionBankSnapshot } from '../knowledge/iqdb.ts';

const witness = ({ ref, accessEpoch, type }: FactSnapshot) => ({ id: ref.id, rev: ref.rev, epoch: accessEpoch, type });
const first = 1 as Revision;

async function originalQuestion(tx: ReadTransaction, fact: FactSnapshot | undefined, prompt: string) {
  if (fact?.type !== assetType) return;
  const { id, rev } = fact.ref;
  if (rev > 1 && (BigInt(fact.accessEpoch) !== BigInt(rev - 1) || !await revisionsOnlyChangeGrants(tx, id, first, rev))) return;
  const asset = tryOr(() => questionAsset(fact.value));
  if (!asset || questionPrompt(asset) !== prompt) return;
  const birth = await readFactCommandBirth(tx, id, { rev: 1, author: 'learner', commandTypes: [confirmIntakeQuestionsCommand] });
  const command = birth?.commandInput;
  if (!isRecord(command)) return;
  const input = tryOr(() => parseConfirmIntakeQuestions(command.input));
  return input && { asset, input, fact };
}

async function sameVersion(tx: ReadTransaction, fact: FactSnapshot, rev: number | undefined, questionId: FactId) {
  if (rev === undefined) {
    const created = await readFactOrigin(tx, questionId);
    const source = await readFactOrigin(tx, fact.ref.id, fact.ref.rev);
    return !!created && !!source && BigInt(source.tick) < BigInt(created.tick);
  }
  return rev === fact.ref.rev || (rev < fact.ref.rev && await revisionsOnlyChangeGrants(tx, fact.ref.id, rev as Revision, fact.ref.rev));
}

// 与发卷命令同一学习者事务。只从已确认的题位反查，未入库或无法证明的题仍可独立成卷。
async function prepareIntakeQuestions(tx: ReadTransaction, draft: IntakePaperDraft) {
  const read = storageRead(tx);
  const materialId = factId(draft.materialId);
  const material = await read.fact(materialId, { mode: 'following' });
  const document = await read.fact(intakeIdFor(materialId), { mode: 'following' });
  const source = intakeDocument(document.value);
  if (material.type !== materialType || material.ref.rev !== draft.expectedMaterialRev || document.type !== intakeFactType ||
      document.ref.rev !== draft.expectedIntakeRev || source.materialId !== materialId) throw new RequestError(409, '题卡已更新，请重新核对。');
  const { links: verifiedLinks, snapshots, held } = await questionBankSnapshot(tx, { purpose: 'storage' });
  const links = Map.groupBy(verifiedLinks, link => link.questionId);
  const cards = new Map(source.extraction.drafts?.questions.map(card => [card.draftId, card]));
  const bind = async (question: IntakePaperDraft['questions'][number]) => {
    const { draftId, partId, prompt } = question;
    const card = cards.get(draftId);
    if (!question.original || !card || held.has(materialId) || held.has(document.ref.id)) return;
    const id = await intakeQuestionId(materialId, draftId, partId);
    const original = await originalQuestion(tx, snapshots.get(id), prompt);
    if (!original) return;
    const { asset, input, fact } = original;
    const item = input.items.find(i => i.draftId === draftId);
    if (!item || input.materialId !== materialId || !await sameVersion(tx, material, input.expectedMaterialRev, id) ||
        !await sameVersion(tx, document, input.expectedIntakeRev, id) ||
        !asset.basis?.some(w => w.type === materialType && w.id === materialId && w.rev === input.expectedMaterialRev)) return;
    const full = intakeQuestionFullPrompt(item);
    const partIdentity = ({ partId, label, prompt }: { partId: string; label: string; prompt: string }) => ({ partId, label, prompt });
    if (item.stem !== card.stem || !sameJsonValue(item.options ?? [], card.options) ||
        !sameJsonValue(item.sharedMaterial ?? null, card.sharedMaterial ?? null) ||
        !sameJsonValue(item.parts?.map(partIdentity) ?? [], card.parts?.map(partIdentity) ?? [])) return;
    const { state, snapshot } = await readQuestionState(read, id);
    if (state.arithmeticPractice || state.restrictions.some(r => ['all', 'practice'].includes(r.scope))) return;
    const basis = new Map([material, document, fact, snapshot].map(f => [f.ref.id, f]));
    await checkSharedMaterialProvenance(read, asset.basis);
    if (partId || item.sharedMaterial) {
      const parentId = partId ? await intakeQuestionId(materialId, draftId)
        : await intakeSharedId(materialId, input.expectedMaterialRev, item.sharedMaterial!.text);
      const shared = [item.sharedMaterial?.text, partId ? full : undefined].filter(Boolean).join('\n\n');
      const parent = await originalQuestion(tx, snapshots.get(parentId), shared);
      const edge = snapshots.get(await intakePartEdgeId(id, parentId));
      const blockId = partId ? draftId : item.sharedMaterial?.id ?? draftId;
      if (!parent || edge?.type !== knowledgeEdgeType || question.sharedMaterials?.length !== 1 ||
          !sameJsonValue(question.sharedMaterials[0]?.pieces, [{ blockId, text: shared }]) ||
          !asset.blocks.some(b => b.body.kind === 'sharedMaterial' && b.body.source.fact.id === parentId)) return;
      const part = parseKnowledgeEdge(edge.value);
      const position = item.parts?.findIndex(p => p.partId === partId);
      if (part.kind !== 'part_of' || part.from.sourceUse.id !== id || part.to.sourceUse.id !== parentId ||
          (partId && (position === undefined || position < 0 || part.scope !== `question-part:${position + 1}`)) ||
          part.from.sourceUse.rev !== 1 || part.from.sourceUse.accessEpoch !== '0' ||
          part.to.sourceUse.rev !== 1 || part.to.sourceUse.accessEpoch !== '0') return;
      const parentState = await readQuestionState(read, parentId);
      if (parentState.state.restrictions.some(r => ['all', 'practice'].includes(r.scope))) return;
      basis.set(parentState.snapshot.ref.id, parentState.snapshot);
      basis.set(parentId, parent.fact);
      basis.set(edge.ref.id, edge);
    } else if (prompt !== full || question.sharedMaterials?.length) return;
    const conceptIds = new Set<FactId>();
    for (const { conceptId, edgeRef } of links.get(id) ?? []) {
      const edge = snapshots.get(edgeRef.id);
      const concept = snapshots.get(conceptId);
      if (!edge || !concept || conceptIds.size >= 20 || conceptIds.has(conceptId)) continue;
      const claim = parseKnowledgeEdge(edge.value);
      const extra = [...claim.sourceUses, ...(claim.verification ? [claim.verification] : [])];
      if (extra.some(u => !snapshots.has(u.id))) continue;
      for (const use of extra) basis.set(use.id, snapshots.get(use.id)!);
      basis.set(edge.ref.id, edge);
      basis.set(conceptId, concept);
      conceptIds.add(conceptId);
    }
    const sourceQuestionRef = { id, rev: fact.ref.rev };
    const referenceId = intakeAnswerReferenceId(id);
    let exact;
    if (question.kind === 'rubric' && question.allowReference && !asset.assessment_contract && !partId && !item.sharedMaterial &&
        (card.questionType !== 'single_choice' || question.choice) && !held.has(referenceId) &&
        [document, material, fact].every(f => hasPurpose(f.purpose, 'teaching'))) {
      const confirmed = await confirmedAnswer(read, materialId, sourceQuestionRef, asset, card,
        async from => from < fact.ref.rev && await revisionsOnlyChangeGrants(tx, id, from, fact.ref.rev));
      if (confirmed) {
        exact = { kind: 'exact', answers: [confirmed.reference], selfCheck: false };
      }
    }
    if ([...basis.keys()].some(key => held.has(key))) return;
    return { ...exact, sourceQuestionRef, conceptIds: [...conceptIds], intakeBasis: [...basis.values()].map(witness) };
  };
  const questions = [];
  for (const question of draft.questions) {
    const verified = await bind(question).catch(error => {
      if (!isFactUnavailable(error) && !(error instanceof AssetBasisError)) throw error;
    });
    questions.push({ ...question, ...verified });
  }
  return questions;
}

export async function saveIntakePaper(
  tx: ReadTransaction, paperId: FactId, intake: IntakePaperDraft, existing: WorkbookPaper | null,
  save: ReturnType<ReturnType<typeof studioHost>['boundHandler']>,
) {
  const questions = await prepareIntakeQuestions(tx, intake);
  const draft = parseRequest(() => workbookDraft({ ...intake, questions }), '微卷格式无效。');
  if (existing) {
    if (!sameWorkbookDraft(existing, draft)) throw new RequestError(409, '题卡或组卷依据已变化，请重新核对。');
    return;
  }
  await save({
    purpose: 'storage', id: commandId(stableId('save-workbook-paper', paperId)), type: saveWorkbookPaperCommand,
    input: { id: paperId, data: { ...draft, savedAt: new Date().toISOString() }, expectedIntakeRev: intake.expectedIntakeRev },
  });
}
