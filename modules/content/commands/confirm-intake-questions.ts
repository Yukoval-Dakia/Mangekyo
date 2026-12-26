import {
  defineCommand, isFactMemoryHeld, type FactId, type FactSnapshot, type FactWrite, type Revision,
} from '@mangekyo/kernel';
import {
  buildSubQuestionAsset, checkTextbookBasis, mergeTextbookBasis, parseAsset, questionAsset, questionPrompt,
  type AssetReadContext, type Block, type QuestionAsset,
} from '../views/asset-contract.ts';
import { rebindIntakeSources } from '../facts/question/intake-sources.ts';
import materialFact from '../facts/material.ts';
import { intakeAnswerReference, intakeAnswerReferenceId, intakeAnswerReferenceType } from '../views/intake-answer-reference.ts';
import {
  assetType, confirmIntakeQuestionsCommand, intakeConceptId, intakeConceptScope, IntakeQuestionConfirmConflict,
  intakeQuestionConceptEdgeId, intakeQuestionFullPrompt, intakeQuestionId, materialType, parseConfirmIntakeQuestions,
  intakeDraftReviews, intakePartEdgeId, intakeSharedId, readIntakeDocument, resolveIntakeConceptEntity,
} from '../views/intake-question-bank.ts';
import { knowledgeEdgeType, parseKnowledgeEdge, sourceUse, type KnowledgeSourceUse } from '../views/knowledge-edge.ts';
import {
  knowledgeName, knowledgeNameId, knowledgeNameType, normalizeKnowledgeName, parseKnowledgeName,
} from '../views/knowledge-entity.ts';
import { compact, contentInvalid, findFact, hasPurpose, jsonDeepEqual, revision, sourceUseOf } from '../views/parse.ts';
import { intakeDiagramAnchors, intakeDiagramSourceType } from '../views/question-public-capture.ts';
import {
  createQuestionWrites, supersedePendingMetaDraft, writeQuestion, writeQuestionRevision,
} from './question/writes.ts';

// 同批更正的母题尚未落库，只允许小题核对已校验的新题版，其他读取仍走原权限检查。
function withRevisedParent(ctx: AssetReadContext, parent: FactSnapshot): AssetReadContext {
  return {
    learner: ctx.learner,
    read: {
      async fact(id, options) {
        if (id === parent.ref.id && options.mode === 'pinned' && options.rev === parent.ref.rev &&
            (!options.requirePurpose || hasPurpose(parent.purpose, options.requirePurpose))) return parent;
        return ctx.read.fact(id, options);
      },
    },
  };
}

export default defineCommand({
  type: confirmIntakeQuestionsCommand, destructive: true, schema: { parse: parseConfirmIntakeQuestions },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const material = await ctx.read.fact(input.materialId, { mode: 'following' });
    if (material.type !== materialType) throw contentInvalid('来源不是拍卷材料。');
    if (material.ref.rev !== input.expectedMaterialRev) {
      throw new IntakeQuestionConfirmConflict('材料版本已变化，请重新核对拍卷题目。');
    }
    materialFact.schema.parse(material.value);
    const teaching = input.purpose === 'teaching';
    const purpose = teaching ? ['storage', 'teaching'] : ['storage'];
    const requirePurpose = (purposes: readonly string[], label: string) => {
      if (teaching && !hasPurpose(purposes, 'teaching')) throw new IntakeQuestionConfirmConflict(`${label}未授权教学用途。`);
    };
    requirePurpose(material.purpose, '这份材料');
    const basis = [{ id: material.ref.id, rev: material.ref.rev, epoch: material.accessEpoch, type: materialType }];
    const citesMaterial = (question: QuestionAsset) => question.basis?.some(source => source.id === material.ref.id);
    const find = (id: FactId) => findFact(ctx.read, id);
    const { intake, document, discipline } = await readIntakeDocument(ctx.read, input.materialId);
    if (input.expectedIntakeRev !== undefined && intake?.ref.rev !== input.expectedIntakeRev) throw new IntakeQuestionConfirmConflict('题卡已更新，请重新核对。');
    const reviews = intakeDraftReviews(intake, input);
    const diagramPaths = new Map(document
      ? intakeDiagramAnchors(document).map(entry => [entry.draftId, entry]) : []);
    const withIntake = (asset: QuestionAsset, draftId: string, includeDiagram = true): QuestionAsset => {
      const diagram = includeDiagram && diagramPaths.get(draftId);
      const review = reviews.get(draftId);
      if (!intake || (!review && !diagram)) return asset;
      requirePurpose(intake.purpose, '原件');
      const witness = { id: intake.ref.id, rev: intake.ref.rev, epoch: intake.accessEpoch, type: intake.type };
      const reviewed = { ...asset, ...review, basis: [...(asset.basis ?? []), witness] };
      if (!includeDiagram) {
        const { intakeStructure: _parent, ...part } = reviewed;
        return part;
      }
      if (!diagram) return reviewed;
      const image: Block = {
        id: 'diagram', parentId: asset.promptBlockId, body: {
          kind: 'image', alt: diagram.caption, source: {
            fact: intake.ref, type: intakeDiagramSourceType, anchor: { kind: 'path', path: diagram.path },
          },
        },
      };
      return { ...reviewed, blocks: [...asset.blocks, image] };
    };
    const [writes, knownConcepts, seenEdges, newQuestions] = [[] as FactWrite[], new Map<string, KnowledgeSourceUse>(), new Set<FactId>(), new Map<FactId, QuestionAsset>()];
    const freshUse = (id: FactId) => sourceUse({ id, rev: 1, accessEpoch: '0' });

    const conceptUse = async (tag: string) => {
      const name = knowledgeName(tag);
      const normalized = normalizeKnowledgeName(name);
      const cached = knownConcepts.get(normalized);
      if (cached) return cached;
      const { id, opened, claimName, confirmationId } = await resolveIntakeConceptEntity(ctx.read, name);
      if (opened) {
        if (opened.entity.kind !== 'concept') throw new IntakeQuestionConfirmConflict('概念标识已被其他记录占用。');
        requirePurpose(opened.snapshot.purpose, '已有概念节点');
        if (teaching && input.items.some(item => item.confirmedAnswer !== undefined) && !opened.redirects.length) {
          const index = await find(await knowledgeNameId('concept', name));
          if (index?.type === knowledgeNameType && !hasPurpose(index.purpose, 'teaching')) {
            const binding = parseKnowledgeName(index.value);
            const concept = parseAsset(opened.snapshot.value);
            if (binding.entityId === id && binding.kind === 'concept' && binding.normalized === normalized &&
                concept.kind === 'concept' && !concept.merged_into && !concept.blocks.length && !concept.aliases.length &&
                concept.basis?.length === 1 && concept.basis[0]?.id === material.ref.id &&
                concept.basis[0].type === materialType && id === await intakeConceptId(name, concept.intakeConfirmationId)) {
              if (index.ref.rev !== 1 || index.accessEpoch !== '0' || index.purpose.length !== 1 ||
                  index.purpose[0] !== 'storage' || await isFactMemoryHeld(ctx.read, index.ref.id)) {
                throw new IntakeQuestionConfirmConflict('请核对概念索引的用途或暂缓状态。');
              }
              writes.push({ kind: 'set_purpose', id: index.ref.id, expectedRev: index.ref.rev, purpose });
            }
          }
        }
      } else {
        if (discipline && intake) requirePurpose(intake.purpose, '原件');
        const data = parseAsset({
          kind: 'concept', title: name, aliases: [], merged_into: null, blocks: [], basis,
          ...compact({ discipline, intakeConfirmationId: confirmationId }),
        });
        writes.push({ kind: 'create', id, factType: assetType, data, purpose });
        if (claimName) writes.push({
          kind: 'create', id: await knowledgeNameId('concept', name), factType: knowledgeNameType,
          data: { kind: 'concept', normalized, entityId: id }, purpose,
        });
      }
      const use = opened ? sourceUseOf(opened.snapshot) : freshUse(id);
      knownConcepts.set(normalized, use);
      return use;
    };

    const revisedParents = new Map<FactId, FactSnapshot>();
    const save = async (id: FactId, asset: QuestionAsset, linked: boolean, stagedParent?: FactId, parent = false) => {
      if (newQuestions.has(id)) return freshUse(id);
      const existing = await find(id);
      if (existing) {
        if (existing.type !== assetType) throw new IntakeQuestionConfirmConflict('题目标识已被其他记录占用。');
        const saved = questionAsset(existing.value);
        if (stagedParent && !saved.blocks.some(b => b.body.kind === 'sharedMaterial' && b.body.source.fact.id === stagedParent)) {
          throw new IntakeQuestionConfirmConflict('已保存小题的共用题干与本次确认内容不一致。');
        }
        const revisedParent = stagedParent ? revisedParents.get(stagedParent) : undefined;
        const sources = new Map([[material.ref.id, material]]);
        if (intake) sources.set(intake.ref.id, intake);
        if (asset.intakeConfirmed && stagedParent) {
          sources.set(stagedParent, revisedParent ?? await ctx.read.fact(stagedParent, { mode: 'following' }));
        }
        const rebound = asset.intakeConfirmed ? rebindIntakeSources(saved, sources) : saved;
        const diagram = (question: QuestionAsset) => question.blocks.find(block => block.id === 'diagram')?.body;
        if (questionPrompt(saved) !== questionPrompt(asset) || !jsonDeepEqual(diagram(rebound), diagram(asset)) ||
            (parent ? !citesMaterial(saved) : saved.title !== asset.title)) {
          throw new IntakeQuestionConfirmConflict('已保存的题面与本次确认内容不一致，请在题库中更正。');
        }
        const data = asset.intakeConfirmed ? questionAsset({
          ...rebound, intakeStructure: asset.intakeStructure,
          basis: mergeTextbookBasis(rebound.basis, asset.basis ?? []),
          intakeConfirmed: true, manualClarificationVerified: asset.manualClarificationVerified,
        }) : saved;
        const changed = !jsonDeepEqual(saved, data);
        if (linked || parent || changed) {
          requirePurpose(existing.purpose, '已有题目');
          await checkTextbookBasis(ctx.read, saved.basis ?? []);
        }
        if (!changed) return sourceUseOf(existing);
        if (!citesMaterial(saved) || input.expectedIntakeRev === undefined) {
          throw new IntakeQuestionConfirmConflict('请按当前原件版本重新核对题目。');
        }
        const context = revisedParent ? withRevisedParent(ctx, revisedParent) : ctx;
        const expectedRev = existing.ref.rev;
        const write = { kind: 'correct' as const, id, expectedRev, data };
        writes.push(
          ...await writeQuestionRevision(context, write, existing.purpose),
          ...await supersedePendingMetaDraft(ctx.read, existing.ref),
        );
        const next = { ...existing, ref: { ...existing.ref, rev: revision(expectedRev + 1) }, value: data };
        if (parent) revisedParents.set(id, next);
        return sourceUseOf(next);
      }
      const prepared = questionAsset(asset);
      writes.push(...(stagedParent && (newQuestions.has(stagedParent) || revisedParents.has(stagedParent))
        ? await createQuestionWrites(ctx, id, prepared, purpose)
        : await writeQuestion(ctx, { id, asset: prepared, teaching }, 'revise')));
      newQuestions.set(id, prepared);
      return freshUse(id);
    };

    const saveAnswer = async (id: FactId, questionRev: Revision, answer: string, expectedRev?: Revision) => {
      const saved = newQuestions.get(id) ?? questionAsset((await ctx.read.fact(id, { mode: 'following' })).value);
      if (!teaching || saved.assessment_contract) throw new IntakeQuestionConfirmConflict('请使用已授权的题目评分标准。');
      if (!citesMaterial(saved)) throw new IntakeQuestionConfirmConflict('参考答案与已保存的题面或原件不符。');
      const referenceId = await intakeAnswerReferenceId(id);
      if (await isFactMemoryHeld(ctx.read, referenceId)) throw new IntakeQuestionConfirmConflict('参考答案已暂缓。');
      const existing = await find(referenceId);
      const data = intakeAnswerReference({ materialId: material.ref.id, questionId: id, questionRev, answer });
      if (!existing && expectedRev === undefined) {
        writes.push({ kind: 'create', id: referenceId, factType: intakeAnswerReferenceType, data, purpose: ['storage'] });
        return;
      }
      if (existing?.type !== intakeAnswerReferenceType) throw new IntakeQuestionConfirmConflict('参考答案标识已占用。');
      const held = intakeAnswerReference(existing.value);
      if (held.materialId !== material.ref.id || held.questionId !== id) throw new IntakeQuestionConfirmConflict('参考答案与原件不符。');
      if (held.answer === data.answer && held.questionRev === data.questionRev) return;
      if (expectedRev !== existing.ref.rev) throw new IntakeQuestionConfirmConflict('参考答案已变化，请刷新后再更正。');
      writes.push({ kind: 'correct', id: referenceId, expectedRev, data });
    };

    const stemAsset = (title: string, prompt: string): QuestionAsset => ({
      kind: 'question', title, promptBlockId: 'prompt', basis,
      blocks: [
        { id: 'prompt', parentId: null, body: { kind: 'text', text: prompt } },
        { id: 'source', parentId: null, body: { kind: 'reference', role: 'citation', target: { fact: material.ref, type: materialType, anchor: { kind: 'whole' } } } },
      ],
    });

    const edge = async (kind: 'targets_concept' | 'part_of', from: KnowledgeSourceUse, to: KnowledgeSourceUse, order?: number) => {
      const id = kind === 'targets_concept' ? await intakeQuestionConceptEdgeId(from.id, to.id) : await intakePartEdgeId(from.id, to.id);
      if (seenEdges.has(id)) return;
      const existing = await find(id);
      if (existing) {
        if (existing.type !== knowledgeEdgeType) throw new IntakeQuestionConfirmConflict('知识边标识已被其他记录占用。');
        parseKnowledgeEdge(existing.value);
      } else writes.push({
        kind: 'create', id, factType: knowledgeEdgeType, purpose,
        data: parseKnowledgeEdge({
          kind, from: { kind: 'question', sourceUse: from }, to: { kind: kind === 'part_of' ? 'question' : 'concept', sourceUse: to },
          sourceUses: [from, to], scope: order === undefined ? intakeConceptScope : `question-part:${order}`,
        }),
      });
      seenEdges.add(id);
    };

    for (const item of input.items) {
      const id = await intakeQuestionId(input.materialId, item.draftId);
      if (item.questionId !== undefined && item.questionId !== id) throw new Error('题目标识与来源草案不匹配。');
      const tags = input.linkConcepts === true ? item.conceptTags ?? [] : [];
      const link = async (use: KnowledgeSourceUse) => { for (const tag of tags) await edge('targets_concept', use, await conceptUse(tag)); };
      const fullPrompt = intakeQuestionFullPrompt(item);
      if (!item.parts?.length && !item.sharedMaterial) {
        const asset = withIntake(stemAsset(item.title, fullPrompt), item.draftId);
        const use = await save(id, asset, tags.length > 0);
        if (item.confirmedAnswer !== undefined) await saveAnswer(id, use.rev, item.confirmedAnswer, item.expectedReferenceRev);
        await link(use);
        continue;
      }
      const shared = item.sharedMaterial;
      const parentId = item.parts?.length ? id : await intakeSharedId(input.materialId, material.ref.rev, shared!.text);
      const stem = stemAsset(shared?.title ?? item.title, item.parts?.length ? [shared?.text, fullPrompt].filter(Boolean).join('\n\n') : shared!.text);
      const parentAsset = item.parts?.length ? withIntake(stem, item.draftId) : stem;
      const parent = await save(parentId, parentAsset, false, undefined, true);
      for (const [index, part] of (item.parts ?? [undefined]).entries()) {
        const partId = part ? await intakeQuestionId(input.materialId, item.draftId, part.partId) : id;
        const asset = buildSubQuestionAsset({ learner: ctx.learner, parent, title: part ? `${item.title} ${part.label}` : item.title, prompt: part ? `${part.label} ${part.prompt}` : fullPrompt });
        const tied = { ...asset, basis: [...(asset.basis ?? []), ...basis] };
        const use = await save(partId, withIntake(tied, item.draftId, !part), true, parentId);
        await edge('part_of', use, parent, part ? index + 1 : undefined);
        await link(use);
      }
    }
    return writes;
  },
});
