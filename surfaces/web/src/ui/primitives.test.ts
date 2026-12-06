import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Button, IconButton } from './Button.tsx';
import { Chip } from './Chip.tsx';
import { ConnectedGroup } from './ConnectedGroup.tsx';
import { InlineDiffView, TriageFlow, formatCalmBadgeCount } from './DeepWorkKit.tsx';
import { DurableJobProgressBar } from './DurableJobProgressBar.tsx';
import { ErrorBoundary } from './ErrorBoundary.tsx';
import {
  applyHighlightSpan,
  eraseHighlightRange,
  hasHighlightOverlap,
} from './highlighter.ts';
import { Banner, CalmEmptyCard, EmptyState, LoadingIndicator } from './StateBlock.tsx';
import {
  StudyObjectChips,
  extractSingleCurrentObject,
  formatStudyObjectClassroomTopic,
  formatStudyObjectCompanionContext,
  type StudyObjectItem,
} from './StudyObjectPicker.tsx';
import { SegmentedItem, SegmentedList, SurfaceCard } from './Surface.tsx';
import {
  dismissUndoToast,
  runOptimisticUndoAction,
  showUndoToast,
} from './UndoToast.tsx';

describe('UI primitives real component rendering', () => {
  it('renders Button, IconButton, Chip, ConnectedGroup, SurfaceCard, and SegmentedList', () => {
    const btnHtml = renderToStaticMarkup(
      createElement(Button, { variant: 'filled', loading: true }, '提交'),
    );
    expect(btnHtml).toContain('m3-btn--filled');
    expect(btnHtml).toContain('aria-busy="true"');
    expect(btnHtml).toContain('disabled=""');
    expect(btnHtml).toContain('提交');

    const linkHtml = renderToStaticMarkup(
      createElement(Button, { variant: 'tonal', href: '/materials' }, '材料库'),
    );
    expect(linkHtml).toContain('<a');
    expect(linkHtml).toContain('href="/materials"');

    const iconBtnHtml = renderToStaticMarkup(
      createElement(IconButton, { label: '关闭', onClick: () => {}, children: '×' }),
    );
    expect(iconBtnHtml).toContain('aria-label="关闭"');
    expect(iconBtnHtml).toContain('m3-btn--icon');

    const staticChipHtml = renderToStaticMarkup(createElement(Chip, { tone: 'sage', children: '课后速记' }));
    expect(staticChipHtml).toContain('data-tone="sage"');
    expect(staticChipHtml).toContain('课后速记');

    const chipHtml = renderToStaticMarkup(
      createElement(Chip, { tone: 'sage', selected: true, onClick: () => {}, children: '已筛选' }),
    );
    expect(chipHtml).toContain('m3-chip--interactive');
    expect(chipHtml).toContain('aria-pressed="true"');

    const groupHtml = renderToStaticMarkup(
      createElement(ConnectedGroup, {
        ariaLabel: '模式',
        value: 'a',
        onChange: () => {},
        options: [{ value: 'a', label: '精讲' }, { value: 'b', label: '速查' }],
      }),
    );
    expect(groupHtml).toContain('role="radiogroup"');
    expect(groupHtml).toContain('aria-checked="true"');
    expect(groupHtml).toContain('精讲');
    expect(groupHtml).toContain('速查');

    const surfaceHtml = renderToStaticMarkup(
      createElement(SurfaceCard, {
        tone: 'low',
        pad: 'compact',
        children: createElement(SegmentedList, { ariaLabel: '清单', children: createElement(SegmentedItem, null, '条目一') }),
      }),
    );
    expect(surfaceHtml).toContain('m3-card');
    expect(surfaceHtml).toContain('m3-segmented-list');
    expect(surfaceHtml).toContain('条目一');
  });

  it('renders StateBlock family and DurableJobProgressBar across statuses', () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(CalmEmptyCard, { title: '当前很安静', description: '无待办', compact: true }),
    );
    expect(emptyHtml).toContain('m3-state--compact');
    expect(emptyHtml).toContain('当前很安静');

    const aliasHtml = renderToStaticMarkup(createElement(EmptyState, { title: '暂无内容' }));
    expect(aliasHtml).toContain('暂无内容');

    const bannerHtml = renderToStaticMarkup(
      createElement(Banner, { tone: 'danger', onDismiss: () => {}, children: '保存失败' }),
    );
    expect(bannerHtml).toContain('role="alert"');
    expect(bannerHtml).toContain('aria-label="收起提示"');

    const loaderHtml = renderToStaticMarkup(createElement(LoadingIndicator, { label: '读取中…', inline: true }));
    expect(loaderHtml).toContain('m3-loader--inline');
    expect(loaderHtml).toContain('读取中…');

    const runningHtml = renderToStaticMarkup(
      createElement(DurableJobProgressBar, {
        job: { status: 'running', stage: 'thinking', error: null },
        progress: 145,
        onCancel: () => {},
        onContinueInBackground: () => {},
      }),
    );
    expect(runningHtml).toContain('正在推演…');
    expect(runningHtml).toContain('aria-valuenow="100"');
    expect(runningHtml).toContain('后台继续');
    expect(runningHtml).toContain('取消');

    const failedHtml = renderToStaticMarkup(
      createElement(DurableJobProgressBar, {
        job: { status: 'failed', stage: 'verify', error: { code: 'timeout', message: '模型超时', status: 504 } },
        onRetry: () => {},
      }),
    );
    expect(failedHtml).toContain('data-tone="danger"');
    expect(failedHtml).toContain('模型超时');
    expect(failedHtml).toContain('重试');
  });

  it('renders ErrorBoundary normal children, fallback state, DeepWorkKit widgets, and StudyObjectChips', () => {
    const okHtml = renderToStaticMarkup(createElement(ErrorBoundary, { scope: 'card', children: createElement('span', null, '正常内容') }));
    expect(okHtml).toContain('正常内容');
    expect(ErrorBoundary.getDerivedStateFromError(new Error('boom')).error?.message).toBe('boom');

    const diffHtml = renderToStaticMarkup(
      createElement(InlineDiffView, { before: '旧表述', after: '新表述', sticky: true, onAccept: () => {} }),
    );
    expect(diffHtml).toContain('手写保护·不覆盖');
    expect(diffHtml).toContain('<del>旧表述</del>');
    expect(diffHtml).toContain('<ins>新表述</ins>');

    const triageHtml = renderToStaticMarkup(
      createElement(TriageFlow, {
        items: [{ id: 't1', title: '核对定义', detail: '补充反例' }],
        onDecision: () => {},
      }),
    );
    expect(triageHtml).toContain('待看提示 · 1');
    expect(triageHtml).toContain('核对定义');
    expect(formatCalmBadgeCount(99)).toBe(1);
    expect(formatCalmBadgeCount(0)).toBe(0);

    const items: StudyObjectItem[] = [
      { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', rev: 2, kind: 'concept', title: '牛顿第二定律', recordKind: 'page' },
    ];
    const chipsHtml = renderToStaticMarkup(createElement(StudyObjectChips, { items, onRemove: () => {} }));
    expect(chipsHtml).toContain('知识点');
    expect(chipsHtml).toContain('牛顿第二定律');
    expect(extractSingleCurrentObject(items)).toEqual({ kind: 'page', id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', rev: 2 });
    expect(formatStudyObjectClassroomTopic(items, '讲例题')).toBe('围绕 【知识点】牛顿第二定律：讲例题');
    expect(formatStudyObjectCompanionContext(items, '')).toContain('【知识点：牛顿第二定律】');
  });
});

describe('highlighter & UndoToast state logic', () => {
  it('merges adjacent same-color spans, splits overlapping colors, and erases ranges cleanly', () => {
    const s1 = applyHighlightSpan([], { start: 0, end: 10, color: 'yellow' });
    const s2 = applyHighlightSpan(s1, { start: 10, end: 15, color: 'yellow' });
    expect(s2).toEqual([{ start: 0, end: 15, color: 'yellow' }]);

    const s3 = applyHighlightSpan(s2, { start: 5, end: 10, color: 'green' });
    expect(s3).toEqual([
      { start: 0, end: 5, color: 'yellow' },
      { start: 5, end: 10, color: 'green' },
      { start: 10, end: 15, color: 'yellow' },
    ]);

    expect(hasHighlightOverlap(s3, 4, 6)).toBe(true);
    expect(hasHighlightOverlap(s3, 15, 20)).toBe(false);
    expect(eraseHighlightRange(s3, 3, 12)).toEqual([
      { start: 0, end: 3, color: 'yellow' },
      { start: 12, end: 15, color: 'yellow' },
    ]);
  });

  it('runs optimistic action with rollback on failure and cleans up timers', async () => {
    const applyOptimistic = vi.fn();
    const rollback = vi.fn();

    const ok = await runOptimisticUndoAction({
      pendingMessage: '保存中…',
      successMessage: '已保存',
      applyOptimistic,
      rollback,
      execute: async () => ({ token: 'u1' }),
      getUndoToken: (r) => r.token,
      onUndo: async () => {},
    });
    expect(ok.ok).toBe(true);
    expect(applyOptimistic).toHaveBeenCalledTimes(1);
    expect(rollback).not.toHaveBeenCalled();

    const fail = await runOptimisticUndoAction({
      pendingMessage: '删除中…',
      successMessage: '已删除',
      errorMessage: '删除失败',
      applyOptimistic,
      rollback,
      execute: async () => { throw new Error('boom'); },
    });
    expect(fail.ok).toBe(false);
    expect(rollback).toHaveBeenCalledTimes(1);

    const id = showUndoToast({ phase: 'success', message: '完成', durationMs: 0 });
    dismissUndoToast(id);
  });
});
