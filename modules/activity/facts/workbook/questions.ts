import { isJson, type FactId, type JsonObject } from '@mangekyo/kernel';
import { intakeWorkbookDiagram } from '@mangekyo/module-capture/views/intake-question-cards';
import { parseTextbookBasis } from '@mangekyo/module-content/views/asset-contract';
import { checkedRecordParser, factIdParser, isTick, parseFinite, parseUniqueList, recordParser, tryFactId, tryOr } from '../../views/validation.ts';
import { gradingText } from '../../views/workbook-grading-rules.ts';
import { normalizeExactWorkbookAnswer, sharedMaterialWitnesses, sourceQuestionRef, workbookRubricVersion } from '../../views/workbook-reference-values.ts';
import type { InlineWorkbookQuestionCore, WorkbookQuestion } from '../../views/workbook-values.ts';
import { isRubricVersion, optionalText, record, text } from './fields.ts';

const numberValue = (value: unknown, label: string): number => parseFinite(value, () => new Error(`${label}必须是数字。`));
const jsonObject = (value: unknown): JsonObject => {
  const row = record(value);
  if (!isJson(row)) throw new Error('冻结题项数据无效。');
  return row;
};
const materialReference = factIdParser(() => new Error('来源材料标识无效。'));
const invalidDiagram = () => new Error('图形作答区的题位、线段或标签无效。');
const diagramRecord = recordParser(invalidDiagram);
const overlayRecord = checkedRecordParser(invalidDiagram);
const diagramCoord = (value: unknown): number => {
  const n = parseFinite(value, invalidDiagram);
  if (n < 0 || n > 1) throw invalidDiagram();
  return n;
};

export type WorkbookDiagramOverlay = ReturnType<typeof workbookDiagramOverlay>;

function workbookDiagramOverlay(value: unknown) {
  const { slotId, lines, labels } = overlayRecord(value, ['slotId', 'lines', 'labels']);
  if (typeof slotId !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$/.test(slotId) ||
      !Array.isArray(lines) || lines.length > 300 || !Array.isArray(labels) || labels.length > 100 || (!lines.length && !labels.length)) {
    throw invalidDiagram();
  }
  return {
    slotId,
    lines: lines.map((line): readonly [number, number, number, number] => {
      if (!Array.isArray(line) || line.length !== 4) throw invalidDiagram();
      return [diagramCoord(line[0]), diagramCoord(line[1]), diagramCoord(line[2]), diagramCoord(line[3])];
    }),
    labels: labels.map(entry => {
      const label = diagramRecord(entry);
      const { x, y, text: labelText } = label;
      if (Object.keys(label).length !== 3 || !gradingText(labelText, 60) || /[\p{Cc}\u2028\u2029]/u.test(labelText)) throw invalidDiagram();
      return { x: diagramCoord(x), y: diagramCoord(y), text: labelText };
    }),
  };
}

const alternatives = (value: unknown, limit: number): string[] =>
  parseUniqueList(
    value, 20, (entry, i) => text(entry, `第 ${i + 1} 条精确答案`, limit), normalizeExactWorkbookAnswer,
    () => new Error('精确答案至少需要一条，最多二十条。'), () => new Error('精确答案不能重复。'), false,
  );

function optionalConceptIds(value: unknown, label: string): readonly FactId[] | undefined {
  if (value == null) return undefined;
  if (!Array.isArray(value) || value.length > 20) throw new Error(`${label}知识点列表无效。`);
  const ids = Array.from(value, tryFactId);
  if (!ids.every(id => id !== undefined)) throw new Error(`${label}知识点标识无效。`);
  return ids.length ? [...new Set(ids)] : undefined;
}

export function draftQuestion(row: Record<string, unknown>, index: number, stored = false): WorkbookQuestion {
  const { kind } = row;
  const label = `第 ${index + 1} 题`;
  const id = `q${index + 1}`;
  const source = sourceQuestionRef(row.sourceQuestionRef);
  const conceptIds = optionalConceptIds(row.conceptIds, label);
  if (row.diagramOverlay !== undefined && (kind === 'bank' || source)) throw new Error('图形作答区须由试卷作者随本卷题面提供。');
  const prompt = text(row.prompt, `${label}题面`, source ? 8000 : 4000, Boolean(source));
  const explanation = optionalText(row.explanation, `${label}解析`, 4000);
  const materials = row.sharedMaterials;
  if (materials !== undefined && (!Array.isArray(materials) || materials.length > 16)) throw new Error(`${label}共享材料无效。`);
  const sharedMaterials = materials?.map(jsonObject);
  if (sharedMaterials?.length && kind !== 'bank' && !tryOr(() => sharedMaterialWitnesses(sharedMaterials))) {
    throw new Error(`${label}共享材料缺少有效来源见证。`);
  }
  if (kind === 'bank' && stored) {
    const { sourceAccessEpoch, sourceBasis, verification, interaction, blocks } = row;
    if (!source || !isTick(sourceAccessEpoch) || !sharedMaterials || (blocks !== undefined && !Array.isArray(blocks))) {
      throw new Error('题库发放记录无效。');
    }
    return {
      id, kind, prompt, explanation: null, sourceQuestionRef: source, sourceAccessEpoch,
      sourceBasis: parseTextbookBasis(sourceBasis), verification: jsonObject(verification),
      ...(conceptIds && { conceptIds }),
      ...(blocks !== undefined && { blocks: blocks.map(jsonObject) }),
      ...(interaction !== undefined && { interaction: jsonObject(interaction) }), sharedMaterials,
    };
  }
  return inlineQuestion(row, {
    id, prompt, explanation, ...(sharedMaterials?.length && { sharedMaterials }), ...(conceptIds && { conceptIds }),
    ...(row.diagramOverlay !== undefined && { diagramOverlay: workbookDiagramOverlay(row.diagramOverlay) }),
    ...(row.intakeDiagram !== undefined && { intakeDiagram: intakeWorkbookDiagram(row.intakeDiagram) }),
    ...(source && { sourceQuestionRef: source }),
  }, label, stored);
}

function inlineQuestion(
  row: Record<string, unknown>, core: InlineWorkbookQuestionCore, label: string, stored: boolean,
): WorkbookQuestion {
  const { kind } = row;
  if (kind === 'numeric') {
    const tolerance = numberValue(row.tolerance, `${label}容差`);
    if (tolerance < 0) throw new Error('容差不能小于零。');
    return { ...core, kind, answer: numberValue(row.answer, `${label}答案`), tolerance, unit: optionalText(row.unit, `${label}单位`, 40) };
  }
  if (kind === 'exact') {
    if (row.selfCheck !== undefined && typeof row.selfCheck !== 'boolean') throw new Error(`${label}自评设置无效。`);
    const answers = alternatives(row.answers, core.sourceQuestionRef ? 4000 : 500);
    return { ...core, kind, answers, selfCheck: row.selfCheck === true };
  }
  if (kind !== 'rubric') throw new Error(`${label}类型无效。`);
  const { rubricVersion = stored ? undefined : workbookRubricVersion } = row;
  if (!isRubricVersion(rubricVersion) || (!stored && rubricVersion !== workbookRubricVersion)) throw new Error(`${label}评分标准版本无效。`);
  return { ...core, kind, rubric: text(row.rubric, `${label}评分标准`, 8000), rubricVersion };
}

export const paperHeader = (row: Record<string, unknown>) => ({
  title: text(row.title, '试卷标题', 240), materialId: row.materialId == null ? null : materialReference(row.materialId),
});
