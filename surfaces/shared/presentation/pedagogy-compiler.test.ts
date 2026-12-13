import { expect, it } from 'vitest';
import { compileArtifact } from './index.ts';

it('applies pedagogy after canvas aliases and security checks, before exposing the compiled view', () => {
  const compile = (html: string) => compileArtifact({
    version: 2, id: 'demo', title: '画板', nodes: [{ id: 'stage', kind: 'canvas', html }],
  });
  expect(compile('<p>正文</p>')).toMatchObject({
    ok: true, view: { sections: [{ nodes: [{ id: 'stage', kind: 'annotatedText', paragraphs: ['正文'] }] }] },
    warnings: expect.arrayContaining([expect.stringContaining('NativeKit')]),
  });
  expect(compile('<input type="range">'.repeat(4))).toMatchObject({
    ok: false, selfHeal: { code: 'EXCESSIVE_CANVAS_CONTROLS', path: expect.stringContaining('stage') },
  });
  expect(compile('<input type="radio">')).toMatchObject({ ok: false, selfHeal: { code: 'DEMO_ASSESSMENT_LEAK' } });
  expect(compile('<p>正文</p><iframe></iframe>')).toMatchObject({ ok: false, error: expect.stringContaining('CSP') });
});
