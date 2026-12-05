import { FactNotFoundError, defineCommand, factId, stableId, type FactId, type FactWrite } from '@mangekyo/kernel';
import materialFact from '../facts/material.ts';
import { assetType, confirmIntakeQuestionsCommand, intakeConceptId, intakeConceptScope, IntakeQuestionConfirmConflict,
  intakeQuestionConceptEdgeId, intakeQuestionFullPrompt, intakeQuestionId, materialType, parseConfirmIntakeQuestions } from '../intake-question-bank.ts';
import { buildSubQuestionAsset, checkTextbookBasis, parseAsset, questionAsset, questionPrompt, type Block, type QuestionAsset } from '../asset.ts';
import { intakeDiagramAnchors, intakeDiagramSourceType } from '../question-public-capture.ts';
import { knowledgeEdgeType, parseKnowledgeEdge, sourceUse, type KnowledgeSourceUse } from '../knowledge-edge.ts';
import { contentStableId, knowledgeName, knowledgeNameId, knowledgeNameType, normalizeKnowledgeName, openKnowledgeEntity,
  openKnowledgeName } from '../knowledge-entity.ts';
import { createQuestionWrites, writeQuestion } from '../question-writes.ts';
import { intakeAnswerReference, intakeAnswerReferenceId, intakeAnswerReferenceType } from '../intake-answer-reference.ts';

export default defineCommand({
  type: confirmIntakeQuestionsCommand, destructive: true, schema: { parse: parseConfirmIntakeQuestions },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const material = await ctx.read.fact(input.materialId, { mode: 'following' });
    if (material.type !== materialType) throw new Error('来源不是拍卷材料。');
    if (material.ref.rev !== input.expectedMaterialRev) throw new Error('材料版本已变化，请重新核对拍卷题目。');
    materialFact.schema.parse(material.value);
    const teaching = input.purpose === 'teaching';
    const purpose = teaching ? ['storage', 'teaching'] : ['storage'];
    function requirePurpose(purposes: readonly string[], label: string) {
      if (teaching && !purposes.includes('teaching') && !purposes.includes('all'))
        throw new IntakeQuestionConfirmConflict(`${label}未授权教学用途。`);
    }
    requirePurpose(material.purpose, '这份材料');
    const basis = [{ id: material.ref.id, rev: material.ref.rev, epoch: material.accessEpoch, type: materialType }];
    const intake = await ctx.read.fact(factId(stableId('intake-document', input.materialId)), { mode: 'following' }).catch(error => {
      if (!(error instanceof FactNotFoundError)) throw error;
    });
    if (input.expectedIntakeRev !== undefined && intake?.ref.rev !== input.expectedIntakeRev)
      throw new IntakeQuestionConfirmConflict('题卡已更新，请重新核对。');
    const intakeValue = intake?.value;
    const diagramPaths = new Map(intake?.type === intakeDiagramSourceType && intakeValue &&
      typeof intakeValue === 'object' && 'materialId' in intakeValue && intakeValue.materialId === input.materialId
      ? intakeDiagramAnchors(intakeValue).map(({ draftId, path }) => [draftId, path]) : []);
    function withDiagram(asset: QuestionAsset, draftId: string): QuestionAsset {
      const path = diagramPaths.get(draftId);
      if (!intake || !path) return asset;
      requirePurpose(intake.purpose, '原件');
      const image: Block = { id: 'diagram', parentId: asset.promptBlockId, body: { kind: 'image', alt: '原卷图式',
        source: { fact: intake.ref, type: intakeDiagramSourceType, anchor: { kind: 'path', path } } } };
      return { ...asset, blocks: [...asset.blocks, image], basis: [...(asset.basis ?? []), {
        id: intake.ref.id, rev: intake.ref.rev, epoch: intake.accessEpoch, type: intakeDiagramSourceType,
      }] };
    }
    const writes: FactWrite[] = [];
    const knownConcepts = new Map<string, KnowledgeSourceUse>(), seenEdges = new Set<FactId>();
    const newQuestions = new Map<FactId, QuestionAsset>();
    const find = (id: FactId) => ctx.read.fact(id, { mode: 'following' }).catch(error => {
      if (!(error instanceof FactNotFoundError)) throw error;
    });
    const freshUse = (id: FactId) => sourceUse({ id, rev: 1, accessEpoch: '0' });

    async function conceptUse(tag: string) {
      const name = knowledgeName(tag), normalized = normalizeKnowledgeName(name);
      const cached = knownConcepts.get(normalized);
      if (cached) return cached;
      const named = await openKnowledgeName(ctx.read, 'concept', name);
      const id = named?.snapshot.ref.id ?? await intakeConceptId(name);
      const opened = named ?? (await find(id) ? await openKnowledgeEntity(ctx.read, id) : undefined);
      let use = freshUse(id);
      if (opened) {
        if (opened.entity.kind !== 'concept') throw new IntakeQuestionConfirmConflict('概念标识已被其他记录占用。');
        requirePurpose(opened.snapshot.purpose, '已有概念节点');
        use = sourceUse({ id, rev: opened.snapshot.ref.rev, accessEpoch: opened.snapshot.accessEpoch });
      } else {
        writes.push(
          { kind: 'create', id, factType: assetType, data: parseAsset({ kind: 'concept', title: name, aliases: [], merged_into: null, blocks: [], basis }), purpose },
          { kind: 'create', id: await knowledgeNameId('concept', name), factType: knowledgeNameType,
            data: { kind: 'concept', normalized, entityId: id }, purpose },
        );
      }
      knownConcepts.set(normalized, use);
      return use;
    }

    async function save(id: FactId, asset: QuestionAsset, linked: boolean, stagedParent?: FactId, parent = false) {
      const staged = newQuestions.get(id);
      if (staged) return freshUse(id);
      const existing = await find(id);
      if (existing) {
        if (existing.type !== assetType) throw new IntakeQuestionConfirmConflict('题目标识已被其他记录占用。');
        const saved = questionAsset(existing.value);
        if (stagedParent && !saved.blocks.some(block => block.body.kind === 'sharedMaterial' && block.body.source.fact.id === stagedParent))
          throw new IntakeQuestionConfirmConflict('已保存小题的共用题干与本次确认内容不一致。');
        if (parent && (questionPrompt(saved) !== questionPrompt(asset) || !saved.basis?.some(source => source.id === material.ref.id)))
          throw new IntakeQuestionConfirmConflict('已保存的共用题干与本次确认内容不一致。');
        if (linked || parent) {
          requirePurpose(existing.purpose, '已有题目');
          await checkTextbookBasis(ctx.read, saved.basis ?? []);
        }
        return sourceUse({ id, rev: existing.ref.rev, accessEpoch: existing.accessEpoch });
      }
      // A new parent has already passed the same command's source checks.
      const prepared = questionAsset(asset);
      writes.push(...(stagedParent && newQuestions.has(stagedParent)
        ? await createQuestionWrites(ctx, id, prepared, purpose)
        : await writeQuestion(ctx, { id, asset: prepared, teaching }, 'revise')));
      newQuestions.set(id, prepared);
      return freshUse(id);
    }

    function stemAsset(title: string, prompt: string): QuestionAsset {
      return { kind: 'question', title, promptBlockId: 'prompt', basis, blocks: [
        { id: 'prompt', parentId: null, body: { kind: 'text', text: prompt } },
        { id: 'source', parentId: null, body: { kind: 'reference', role: 'citation',
          target: { fact: material.ref, type: materialType, anchor: { kind: 'whole' } } } },
      ] };
    }

    async function edge(kind: 'targets_concept' | 'part_of', from: KnowledgeSourceUse, to: KnowledgeSourceUse, order?: number) {
      const id = kind === 'targets_concept' ? await intakeQuestionConceptEdgeId(from.id, to.id)
        : await contentStableId(knowledgeEdgeType, kind, from.id, to.id);
      if (seenEdges.has(id)) return;
      const existing = await find(id);
      if (existing) {
        if (existing.type !== knowledgeEdgeType) throw new IntakeQuestionConfirmConflict('知识边标识已被其他记录占用。');
        parseKnowledgeEdge(existing.value);
      } else writes.push({ kind: 'create', id, factType: knowledgeEdgeType, purpose, data: parseKnowledgeEdge({
        kind, from: { kind: 'question', sourceUse: from }, to: { kind: kind === 'part_of' ? 'question' : 'concept', sourceUse: to },
        sourceUses: [from, to], scope: order === undefined ? intakeConceptScope : `question-part:${order}`,
      }) });
      seenEdges.add(id);
    }

    for (const item of input.items) {
      const id = await intakeQuestionId(input.materialId, item.draftId);
      if (item.questionId !== undefined && item.questionId !== id) throw new Error('题目标识与来源草案不匹配。');
      const tags = input.linkConcepts === true ? item.conceptTags ?? [] : [];
      const link = async (use: KnowledgeSourceUse) => {
        for (const tag of tags) await edge('targets_concept', use, await conceptUse(tag));
      };
      const fullPrompt = intakeQuestionFullPrompt(item);
      if (!item.parts?.length && !item.sharedMaterial) {
        const use = await save(id, withDiagram(stemAsset(item.title, fullPrompt), item.draftId), tags.length > 0);
        if (item.confirmedAnswer !== undefined) {
          const saved = newQuestions.get(id) ?? questionAsset((await ctx.read.fact(id, { mode: 'following' })).value);
          if (!teaching || saved.assessment_contract) throw new IntakeQuestionConfirmConflict('请使用已授权的题目评分标准。');
          if (questionPrompt(saved) !== fullPrompt || !saved.basis?.some(source => source.id === material.ref.id))
            throw new IntakeQuestionConfirmConflict('参考答案与已保存的题面或原件不符。');
          const referenceId = await intakeAnswerReferenceId(id);
          const existing = await find(referenceId);
          const data = intakeAnswerReference({ materialId: material.ref.id, questionId: id, questionRev: use.rev, answer: item.confirmedAnswer });
          if (existing?.type === intakeAnswerReferenceType) {
            const held = intakeAnswerReference(existing.value);
            if (held.materialId !== material.ref.id || held.questionId !== id) throw new IntakeQuestionConfirmConflict('参考答案与原件不符。');
            if (held.answer !== data.answer || held.questionRev !== data.questionRev) {
              if (item.expectedReferenceRev !== existing.ref.rev)
                throw new IntakeQuestionConfirmConflict('参考答案已变化，请刷新后再更正。');
              writes.push({ kind: 'correct', id: referenceId, expectedRev: existing.ref.rev, data });
            }
          } else if (!existing && item.expectedReferenceRev === undefined) {
            writes.push({ kind: 'create', id: referenceId, factType: intakeAnswerReferenceType, data, purpose: ['storage'] });
          } else throw new IntakeQuestionConfirmConflict('参考答案标识已占用。');
        }
        await link(use);
        continue;
      }
      const shared = item.sharedMaterial;
      const parentId = item.parts?.length ? id : await contentStableId('content.intakeSharedMaterial', input.materialId, String(material.ref.rev), shared!.text);
      const parentPrompt = item.parts?.length ? [shared?.text, fullPrompt].filter(Boolean).join('\n\n') : shared!.text;
      const stem = stemAsset(shared?.title ?? item.title, parentPrompt);
      const parent = await save(parentId, item.parts?.length ? withDiagram(stem, item.draftId) : stem, false, undefined, true);
      for (const [index, part] of (item.parts ?? [undefined]).entries()) {
        const partId = part ? await intakeQuestionId(input.materialId, item.draftId, part.partId) : id;
        const asset = buildSubQuestionAsset({ learner: ctx.learner, parent, title: part ? `${item.title} ${part.label}` : item.title,
          prompt: part ? `${part.label} ${part.prompt}` : fullPrompt });
        const tied = { ...asset, basis: [...(asset.basis ?? []), ...basis] };
        const use = await save(partId, part ? tied : withDiagram(tied, item.draftId), true, parentId);
        await edge('part_of', use, parent, part ? index + 1 : undefined);
        await link(use);
      }
    }
    return writes;
  },
});
