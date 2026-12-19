import { isRecord } from '@mangekyo/kernel';
import { alignBlindDropRegion } from './blind-drop-alignment.ts';
import { diagramBoxInEncodedPage, paperBox, type DiagramCropRef, type PaperBox } from './diagram-crop.ts';
import { buildVisionPaperOcrPrompt, parseStructuredPaperOcr, type StructuredPaperOcr } from './vision-paper-ocr.ts';

export function blindDropOcrPrompt(options: Parameters<typeof buildVisionPaperOcrPrompt>[0]) {
  const prompts = buildVisionPaperOcrPrompt(options);
  return {
    ...prompts,
    userPrompt: `${prompts.userPrompt}
在输出的每道题上，若可见物理受力图、光路图、电路图、化学装置图、三视图、流程框图或其他空间图式，加 diagramBox: [左,上,右,下]，四边为本页从左上起 0–1000 的整数坐标。一个框必须完整包括此题的图式、相邻原印刷底图、网格、字母和引脚编号及手绘补充；没有图式就省略此字段。
只描述图上可辨认的空间关系、标记和手绘连接，放进 diagramDescription，最多 500 字。禁止推断图上未画出的关系。
如果本页是空白草稿定位纸（有四个带 1/2/3/4 个黑点的方形角标），按点数填写顶层 alignmentCorners: [[x,y],[x,y],[x,y],[x,y]]。按演算区域拆成独立题卡，缺题号时用草稿区编号和题型 other，演算转写到 studentAnswer。每张卡用 scratchBox 表示相对四个角标围成的区域的 0–1000 坐标；本页找不到全部四个角标时省略 alignmentCorners 并用普通页坐标 diagramBox。`,
  };
}

export function parseBlindDropOcr(raw: unknown, allowScratch = true): {
  readonly ocr: StructuredPaperOcr; readonly regions: readonly (PaperBox | undefined)[];
} {
  const value: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const ocr = parseStructuredPaperOcr(value);
  const root = isRecord(value) ? value : undefined;
  const questions: readonly unknown[] = Array.isArray(root?.questions) ? root.questions : [];
  return {
    ocr,
    regions: questions.map(question => {
      const row = isRecord(question) ? question : undefined;
      const bbox = row?.diagramBox ?? (isRecord(row?.diagram) ? row.diagram.bbox : undefined);
      const scratch = allowScratch ? alignBlindDropRegion(root?.alignmentCorners, row?.scratchBox) : undefined;
      return scratch ?? paperBox(bbox);
    }),
  };
}

export function bindBlindDropDiagramCrops(
  recognized: ReturnType<typeof parseBlindDropOcr>, source: Omit<DiagramCropRef, 'bbox'>, orientation: number | null,
): StructuredPaperOcr {
  return {
    ...recognized.ocr,
    ...(recognized.ocr.spatialAnchors && {
      spatialAnchors: recognized.ocr.spatialAnchors.map((anchor, i) => ({
        ...anchor, page: source.page, id: 'board-' + source.page + '-' + i, bbox: diagramBoxInEncodedPage(anchor.bbox, orientation),
      })),
    }),
    questions: recognized.ocr.questions.map((question, index) => {
      const bbox = recognized.regions[index];
      return bbox ? { ...question, diagramCropRef: { ...source, bbox: diagramBoxInEncodedPage(bbox, orientation) } } : question;
    }),
  };
}
