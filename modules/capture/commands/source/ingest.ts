import { factId } from '@mangekyo/kernel';
import { hasLearnerEdit } from '../../facts/source/envelope.ts';
import { captureObject as object, captureText as text } from '../../views/parse.ts';
import { captureSourceType, requireSourceCropPage, sourceEnvelope } from '../../views/source.ts';

export function sourceInputWrite(input: unknown, confirmed: boolean) {
  const row = object(input);
  if (row.purpose !== undefined && !Array.isArray(row.purpose)) throw new Error('原件用途无效。');
  const envelope = row.paperReturn === undefined ? row.envelope : { ...object(row.envelope), paperReturn: row.paperReturn };
  const id = text(row.id, '原件标识', 26);
  const purpose: readonly string[] = row.purpose?.map(value => text(value, '原件用途', 100)) ?? ['storage'];
  const data = sourceEnvelope(envelope);
  if (data.paperAnswerEdits !== undefined) throw new Error('初次交入不能指定作答更正。');
  for (const { body } of data.unit.blocks) requireSourceCropPage(body.crop_ref, data.originals);
  if (data.externalBlockRevisions !== undefined) throw new Error('初次交入不能指定外部块版本。');
  if (!purpose.includes('storage') || purpose.includes('all')) throw new Error('原件用途须显式指定。');
  if (data.urlReadConfirmed && !purpose.includes('learning') && !purpose.includes('teaching')) {
    throw new Error('仅保存的链接不能抓取正文。');
  }
  if (data.workbookAttachment?.scope === 'once' && purpose.some(use => use === 'background-research' || use === 'teaching' || use === 'learning')) {
    throw new Error('仅本次使用的单题照片不能授予后台教研或教学用途。');
  }
  if (data.unit.blocks.some(hasLearnerEdit)) throw new Error('创建原件不能声明已澄清或手改。');
  const write = { kind: 'create' as const, id: factId(id), factType: captureSourceType, data, purpose };
  const needsConfirmation = data.transcriptConfirmed === true || data.urlReadConfirmed === true;
  if (needsConfirmation !== confirmed) {
    throw new Error(needsConfirmation ? '请由学习者确认转写或读取链接后保存。' : '本次交入无需确认，请直接保存原件。');
  }
  return write;
}
