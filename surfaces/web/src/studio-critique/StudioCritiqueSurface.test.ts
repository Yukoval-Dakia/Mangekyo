import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { appendDraftRevision, buildStudioSummaryMarkdown, createStudioProject, lockStudioSpine } from '../../../../modules/content/views/critique-project.ts';
import { StudioCritiqueSurface } from './StudioCritiqueSurface.tsx';

describe('MAN-133 StudioCritiqueSurface & learner-friendly summary', () => {
  it('renders StudioCritiqueSurface without ArtifactView mount={null} error banner', () => {
    const html = renderToStaticMarkup(createElement(StudioCritiqueSurface));
    expect(html).toContain('长文打磨与随手灵感');
    expect(html).not.toContain('此活动当前不可用');
  });

  it('formats project summary in natural Chinese without raw English developer jargon', () => {
    const now = '2026-12-09T02:00:00.000Z';
    const created = createStudioProject({
      id: 'proj-1', title: 'Rust 异步取消安全分析', kind: 'code', goal: '保证取消安全', constraints: [], nowIso: now,
    });
    const spined = lockStudioSpine(created, {
      thesisOrGoal: '在任意 await 点取消不丢数据', structureNodes: ['准备阶段', '提交阶段'], counterTensions: ['中途取消'], nowIso: now,
    });
    const drafted = appendDraftRevision(spined, { body: 'async fn send() {}', createdAt: now });
    const md = buildStudioSummaryMarkdown(drafted);
    expect(md).toContain('编程项目');
    expect(md).toContain('正文打磨');
    expect(md).toContain('已定主干');
    expect(md).not.toMatch(/\(code\)|`draft`|v0-spine \(pinned\)|零污染/);
  });
});
