import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StudioCritiqueSurface } from './StudioCritiqueSurface.tsx';

describe('MAN-133 StudioCritiqueSurface', () => {
  it('renders StudioCritiqueSurface without ArtifactView mount={null} error banner', () => {
    const html = renderToStaticMarkup(createElement(StudioCritiqueSurface));
    expect(html).toContain('长文打磨与随手灵感');
    expect(html).not.toContain('此活动当前不可用');
  });
});
