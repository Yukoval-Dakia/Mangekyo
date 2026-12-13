import { expect, it } from 'vitest';
import { classroomPdfContent } from './views/classroom-pdf-content.ts';

it('prints both diagram generations, fenced prose and archived turns as human descriptions', () => {
  const source = '<Sim>function onStep(){}</Sim>';
  const markdown = ['```mkx fallback="回路面积变化"', source, '```'].join('\n');
  const session = { id: 's1', turns: [{ turnId: 't1', message: markdown }] };
  const classroom = {
    topic: '电磁感应与动量', rev: 1, sessionId: 's1',
    steps: [{ id: 'intro', title: '引入', status: 'presented', turnId: 't1' }],
  };
  const blocks = [
    { id: 'p', kind: 'explanation', markdown },
    { id: 'old', kind: 'artifact', view: { fallback: '旧导轨' } },
    { id: 'lab', kind: 'mkx', source, fallback: '双杆速度趋同' },
  ].map(block => ({ ...block, title: '导轨', status: 'presented' }));
  const sheet = classroomPdfContent({ classroom: { ...classroom, handout: { blocks } }, session });
  expect(sheet?.pieces.map(p => p.pdfContent)).toEqual(
    ['回路面积变化', '旧导轨', '双杆速度趋同'].map(text => [{ kind: 'text', text }]),
  );
  const history = classroomPdfContent({ classroom, session });
  expect(JSON.stringify(history)).toContain('回路面积变化');
  expect(JSON.stringify([sheet, history])).not.toMatch(/mkx|<Sim|onStep/);
});
