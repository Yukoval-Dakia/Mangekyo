import { factId, type FactSnapshot, type ReadContext } from '@mangekyo/kernel';
import {
  assetType, checkQuestionTeachingSources, checkSharedMaterialProvenance, freezeQuestionAssessment, parseTextbookBasis,
  publicQuestionBlocks, questionAsset, sameJsonValue,
  type QuestionAsset,
} from '@mangekyo/module-content/facts/asset-contract';
import { projectPublicCaptureMaterial, projectQuestionPrompt, readQuestionPartMaterial, publicQuestionImage, questionTopologyInputs } from '@mangekyo/module-content/facts/question-release';
import { anchoredWorkbookSlots, type PdfContent, type PdfCropRef, type PdfDiagram, type PdfPrintPiece } from './anchored-pdf.ts';
import { captureObject, captureRef, captureText } from './parse.ts';

import { intakeWorkbookDiagram, readIntakeWorkbookDiagram } from './intake-question-cards.ts';

type Projection = Extract<Awaited<ReturnType<typeof projectQuestionPrompt>>, { kind: 'ready' }>['content'];
type PublicBlock = NonNullable<Projection['blocks']>[number];
type Material = PdfPrintPiece & { readonly itemId: null };
type QuestionRef = Pick<FactSnapshot['ref'], 'id' | 'rev'>;

function printBlocks(blocks: readonly PublicBlock[] | undefined, question: QuestionRef): PdfContent[] {
  return (blocks ?? []).flatMap((block): PdfContent[] => {
    switch (block.kind) {
      case 'text': return [{ kind: 'text', text: block.text }];
      case 'formula': return [{ kind: 'formula', text: block.latex }];
      case 'table': return [{ kind: 'table', rows: block.rows }];
      case 'image': return [{ kind: 'image', alt: block.alt, crop: { question, blockId: block.id } }];
      case 'list': return block.items.flatMap((item, index) => [
        { kind: 'text', text: block.order === 'number' ? `${index + 1}.` : '•' },
        ...printBlocks([item], question),
      ]);
      case 'reference': return [{ kind: 'text', text: block.role === 'citation' ? '引用' : '参阅作品' }];
      case 'interaction': return []; // Printed through the frozen response slots.
    }
  });
}

function printControls(controls: Projection['controls']): PdfContent[] {
  return controls.flatMap(projection => 'controls' in projection && Array.isArray(projection.controls) ? projection.controls.flatMap(input => {
    const control = captureObject(input);
    if (typeof control.label !== 'string') return [];
    const content: PdfContent[] = [{ kind: 'text', text: control.label }];
    if (control.kind === 'selection' && Array.isArray(control.items)) {
      const labels = control.items.map(item => captureText(captureObject(item).label, '作答选项', 160));
      const tail = typeof control.tail === 'string' ? control.tail : '';
      content.push({ kind: 'text', text: control.layout === 'passage' ? labels.join('') + tail : labels.join(' · ') + tail });
    }
    return content;
  }) : []);
}

const topologyGrid: PdfDiagram['lines'] = Array.from({ length: 9 }, (_, i) => (i + 1) / 10)
  .flatMap<readonly [number, number, number, number]>(n => [[n, 0, n, 1], [0, n, 1, n]]);

async function printMaterial(
  read: ReadContext, question: { readonly ref: QuestionRef; readonly asset: QuestionAsset }, material: Projection['sharedMaterials'][number],
): Promise<Material> {
  const { source, pieces, blocks } = material;
  const ref = { id: source.id, rev: source.rev };
  const shared = publicQuestionBlocks(question.asset).find(block => block.id === material.blockId)?.body;
  const content: PdfContent[] = [];
  if (shared?.kind === 'sharedMaterial' && source.type === 'capture.source') {
    for (const piece of pieces) {
      content.push({ kind: 'text', text: piece.text });
      if (await publicQuestionImage(read, question.asset, { ...shared.source, anchor: { kind: 'block', blockId: piece.blockId } })) {
        content.push({ kind: 'image', alt: '', crop: { question: question.ref, blockId: piece.blockId, materialId: material.blockId } });
      }
    }
  } else {
    content.push(...pieces.map(piece => ({ kind: 'text' as const, text: piece.text })), ...printBlocks(blocks, ref));
  }
  return { blockId: materialKey(ref, pieces), itemId: null, text: pieces.map(piece => piece.text).join('\n'), pdfContent: content };
}

function materialKey(ref: { readonly id: string; readonly rev: number }, pieces: readonly { readonly blockId: string }[]) {
  return JSON.stringify([ref.id, ref.rev, pieces.map(piece => piece.blockId)]);
}

export async function inlinePdfDiagram(read: ReadContext, materialId: unknown, value: unknown) {
  const diagram = intakeWorkbookDiagram(value);
  const document = typeof materialId === 'string' && await readIntakeWorkbookDiagram(read, factId(materialId), diagram);
  if (!document) throw new Error('冻结卷题图来源与原件不符。');
  return { kind: 'intake' as const, document, draftId: diagram.draftId };
}

export async function resolvePdfQuestionImage(read: ReadContext, crop: PdfCropRef) {
  const ref = captureRef(crop.question);
  const fact = await read.fact(ref.id, { mode: 'pinned', rev: ref.rev });
  if (fact.type === 'activity.workbookPaper' && crop.materialId === undefined) {
    const paper = captureObject(fact.value);
    if (!Array.isArray(paper.questions)) return undefined;
    const question = paper.questions.map(value => captureObject(value)).find(item => item.id === crop.blockId);
    if (!question || question.kind === 'bank' || !question.intakeDiagram) return undefined;
    return inlinePdfDiagram(read, paper.materialId, question.intakeDiagram);
  }
  if (fact.type !== assetType) return undefined;
  await read.fact(ref.id, { mode: 'pinned', rev: ref.rev, requirePurpose: 'teaching' });
  const question = questionAsset(fact.value);
  await checkQuestionTeachingSources(read, question);
  const body = publicQuestionBlocks(question).find(block => block.id === (crop.materialId ?? crop.blockId))?.body;
  if (crop.materialId === undefined && body?.kind === 'image') return publicQuestionImage(read, question, body.source);
  if (crop.materialId === undefined || body?.kind !== 'sharedMaterial' || body.source.type !== 'capture.source') return undefined;
  const { fact: material, anchor } = body.source;
  const pinned = await read.fact(material.id, { mode: 'pinned', rev: material.rev, requirePurpose: 'teaching' });
  if (pinned.type !== body.source.type || !projectPublicCaptureMaterial(pinned.value, anchor)?.some(piece => piece.blockId === crop.blockId))
    return undefined;
  return publicQuestionImage(read, question, { ...body.source, anchor: { kind: 'block', blockId: crop.blockId } });
}

export async function projectPdfQuestion(
  read: ReadContext, source: { readonly ref: QuestionRef; readonly asset: QuestionAsset },
  frozen?: { readonly prompt: string; readonly materials: unknown; readonly sourceBasis?: unknown },
) {
  const { asset, ref: { id, rev } } = source;
  const ref = { id, rev };
  const slots = asset.response_schema && asset.assessment_contract ? freezeQuestionAssessment(asset, ref).items[0]?.slots : undefined;
  const projection = await projectQuestionPrompt(read, asset, slots, ref);
  if (projection.kind === 'blocked') throw new Error(projection.reason);
  const { prompt, blocks, sharedMaterials, controls } = projection.content;
  if (frozen) {
    if (prompt !== frozen.prompt) throw new Error('来源题目与冻结题面不符。');
    if (frozen.materials !== undefined) {
      if (!Array.isArray(frozen.materials)) throw new Error('冻结共享材料无效。');
      if (frozen.materials.length && !sharedMaterials.length && frozen.sourceBasis !== undefined) {
        const basis = parseTextbookBasis(frozen.sourceBasis);
        const edges = basis.filter(source => source.type === 'content.knowledgeEdge');
        if (edges.length !== 1) throw new Error('冻结题组缺少唯一关系依据。');
        await checkSharedMaterialProvenance(read, basis);
        sharedMaterials.push(await readQuestionPartMaterial(read, ref, edges[0]!));
      }
      if (frozen.materials.length && frozen.materials.length !== sharedMaterials.length)
        throw new Error('共享材料与冻结题面不符。');
      const seen = new Set<string>();
      for (const input of frozen.materials) {
        const { blockId, pieces, source } = captureObject(input);
        const pinned = sharedMaterials.find(material => material.blockId === blockId);
        if (!pinned || seen.has(pinned.blockId) || !sameJsonValue(pieces, pinned.pieces))
          throw new Error('共享材料与冻结题面不符。');
        seen.add(pinned.blockId);
        if (source === undefined) continue; // Legacy bank rows froze only the block and its text pieces.
        const saved = captureObject(source);
        if (saved.id !== pinned.source.id || saved.rev !== pinned.source.rev || saved.type !== pinned.source.type ||
            (saved.epoch !== undefined && saved.epoch !== pinned.source.accessEpoch) ||
            (saved.accessEpoch !== undefined && saved.accessEpoch !== pinned.source.accessEpoch))
          throw new Error('共享材料来源与冻结题面不符。');
      }
    }
  }
  const overlay = controls.find(control => control.kind === 'diagram_overlay');
  const diagrams = new Set(slots && questionTopologyInputs(asset.assessment_contract, slots)
    .filter(input => input.kind === 'diagram').map(input => input.slotId));
  const pdfSlots = anchoredWorkbookSlots({ slots }, overlay).map(slot => slot.diagram || diagrams.has(slot.slotId)
    ? { ...slot, diagram: { lines: [...topologyGrid, ...(slot.diagram?.lines ?? [])], labels: slot.diagram?.labels ?? [] } }
    : slot);
  return {
    prompt, content: [...printBlocks(blocks, ref), ...printControls(controls)],
    materials: await Promise.all(sharedMaterials.map(material => printMaterial(read, { asset, ref }, material))),
    pdfSlots,
  };
}

/** Inline intake questions freeze learner-edited material text with its own source witness. */
export async function inlinePdfMaterials(read: ReadContext, input: unknown): Promise<readonly Material[]> {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new Error('冻结共享材料无效。');
  return Promise.all(input.map(async value => {
    const { source, pieces } = captureObject(value);
    const basis = parseTextbookBasis([source]);
    const witness = basis[0];
    if (!witness || !Array.isArray(pieces)) throw new Error('冻结共享材料无效。');
    await checkSharedMaterialProvenance(read, basis);
    const checked = pieces.map(value => {
      const piece = captureObject(value);
      return { blockId: captureText(piece.blockId, '共享材料位置', 200), text: captureText(piece.text, '共享材料', 2_000_000) };
    });
    const text = checked.map(piece => piece.text).join('\n');
    return { blockId: materialKey(witness, checked), itemId: null, text };
  }));
}
