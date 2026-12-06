import { afterEach, expect, it, vi } from 'vitest';
import { draftFromTemplate, saveStudyMethod, undoStudyMethod, type StudyMethodTemplate } from './study-method-templates-model';

const deletion = vi.hoisted(() => ({ watermark: '2' }));
vi.mock('./deletion-watermark', () => ({
  observedDeletionWatermark: () => deletion.watermark,
  synchronizeDeletion: async () => deletion.watermark,
}));
vi.mock('./api', () => ({ api: vi.fn(), requestId: () => 'submit', remembered: () => null }));

import { api } from './api';
const send = vi.mocked(api);
const source: StudyMethodTemplate = {
  templateId: 'method', version: 2, name: '先预测', goal: '独立检验',
  disciplineTags: [], observationRequirements: [], steps: [], author: 'co_created',
  undoToken: 'undo:method-template:old',
};

afterEach(() => send.mockReset());

it('submits a proposed revision and applies only the server template and undo receipt', async () => {
  const draft = draftFromTemplate(source);
  const published = { ...source, version: 3, name: '服务端模板' };
  send.mockResolvedValueOnce({ template: published, undoToken: 'undo:method-template:server' });
  const saved = await saveStudyMethod(draft, 2, '2');
  expect(send.mock.calls[0]?.[1]?.body).toEqual({
    ...draft, version: 3, replacesVersion: 2, requestId: 'submit', deletionWatermark: '2',
  });
  expect(saved).toEqual({ ...published, undoToken: 'undo:method-template:server' });
  send.mockResolvedValueOnce({ status: 'undone', templateId: 'method', template: source });
  expect(await undoStudyMethod(saved, '2', 'undo-id')).toEqual(source);
  expect(send.mock.calls[1]?.[1]?.body).toMatchObject({ undoToken: saved.undoToken, requestId: 'undo-id' });
});

it('rejects missing receipts and submits nothing after the deletion watermark changes', async () => {
  send.mockResolvedValueOnce({});
  await expect(saveStudyMethod(draftFromTemplate(source), 2, '2')).rejects.toThrow('保存回执');
  await expect(saveStudyMethod(draftFromTemplate(source), 2, '1')).rejects.toThrow('删除水位');
  expect(send).toHaveBeenCalledOnce();
});
