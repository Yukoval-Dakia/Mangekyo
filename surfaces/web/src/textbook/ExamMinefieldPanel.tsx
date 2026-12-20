import { useState } from 'react';
import MathText, { MathLabel } from '../math-text.tsx';
import { useResource } from '../workspace';
import { extractBlockThoughtPin } from './blocks.tsx';
import type { Body, Page, PageMinefieldInput } from './contract.ts';
import { blockTitle } from './outline.ts';

const KIND_LABEL: Partial<Record<Body['kind'], string>> = {
  formula: '核心公式', table: '对照表', text: '要点', reference: '关联旧作', mkx: '图解要点',
};
const PITFALL_CALLOUT_RE = /^>\s*\[!pitfall\](?:\s|$)/imu;
const CLEAN_TEXT_RE = /\[pin:[^\]]+\]\s*|^>\s*\[!(?:intuition|example|pitfall|check)\]\s*|^#+\s*/gimu;

export function ExamMinefieldPanel({ page, pinned = false }: { readonly page: Page; readonly pinned?: boolean }) {
  const [cloze, setCloze] = useState(false);
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(() => new Set());
  const path = page.minefield === undefined
    ? `/textbooks/${encodeURIComponent(page.id)}/minefield${pinned ? `?rev=${encodeURIComponent(String(page.rev))}` : ''}` : null;
  const remote = useResource<{ minefield?: PageMinefieldInput }>(path);
  const active = page.minefield ?? remote.data?.minefield;
  const loading = path !== null && !remote.data && !remote.error;
  const elasticByBlock = new Map((page.elastic?.blocks ?? []).map(item => [item.blockId, item]));
  const invariants: { id: string; cue: string; text: string }[] = [];
  const blockPitfalls: { id: string; cue: string; text: string }[] = [];
  const inlinePins: { id: string; note: string }[] = [];
  for (const b of page.blocks) {
    const pin = extractBlockThoughtPin(b.body);
    if (pin) inlinePins.push({ id: `inline-${b.id}`, note: pin });
    const raw = blockTitle(b.body).replace(CLEAN_TEXT_RE, '').replace(/^>\s*/gm, '').trim();
    if (!raw || b.body.kind === 'table' || (b.body.kind === 'text' && /^#{1,4}\s/.test(b.body.text.trim()))) continue;
    const text = b.body.kind === 'formula' ? `$$${raw}$$` : raw;
    const label = KIND_LABEL[b.body.kind] ?? '页面要点';
    const hasPitfallCallout = b.body.kind === 'text' && PITFALL_CALLOUT_RE.test(b.body.text.trim());
    const hasFaultAnchor = Boolean(elasticByBlock.get(b.id)?.inlineMeta?.faultInhibitionAnchor);
    if (hasPitfallCallout || hasFaultAnchor || (b.body.kind === 'reference' && b.body.role === 'work')) {
      blockPitfalls.push({ id: b.id, cue: `${label} #${blockPitfalls.length + 1}`, text });
    } else if (b.body.kind === 'formula' || b.body.kind === 'text' || b.body.kind === 'mkx') {
      invariants.push({ id: b.id, cue: `${label} #${invariants.length + 1}`, text });
    }
  }
  const crystals = (active?.mistakeCrystals ?? []).slice(0, 4);
  const seenPins = new Set<string>();
  const allPins = [...(active?.thoughtPins ?? []), ...inlinePins].filter(p => {
    const k = p.note.trim();
    return Boolean(k && !seenPins.has(k) && seenPins.add(k));
  });
  const personal = [
    ...crystals.map(c => ({
      id: `cry-${c.id}`, cue: `易错点 · ${c.conceptTitle}`, text: c.rule, meta: c.sourceCount ? `来自 ${c.sourceCount} 条记录` : '',
    })),
    ...(active?.pitfalls ?? []).slice(0, 4)
      .map(p => ({ id: `pit-${p.id}`, cue: p.title, text: p.detail, meta: '' })),
    ...allPins.slice(0, 3).map(p => ({ id: `pin-${p.id}`, cue: '思维图钉', text: p.note, meta: '' })),
  ];
  const core = invariants.slice(0, 6);
  const pitfalls = [...personal, ...blockPitfalls.slice(0, Math.max(0, 6 - personal.length)).map(p => ({ ...p, meta: '' }))];
  return (
    <section className="m3-card tb-minefield" aria-label="考前速览">
      <header className="tb-actions">
        <div>
          <strong>考前速览 · <MathLabel text={page.title} /></strong>
          <p>一眼过核心结论与你的易错点，随时开启遮盖抽背。</p>
        </div>
        <button type="button" className="m3-btn m3-btn--outlined m3-btn--sm"
          onClick={() => { setCloze(v => !v); setRevealed(new Set()); }}>{cloze ? '退出遮盖抽背' : '开启遮盖抽背'}</button>
      </header>
      <div>
        <h4>核心结论与公式（{core.length}）</h4>
        {!core.length ? <p>当前章节暂无整理好的核心条目。</p> : (
          <ul>{core.map(item => (
            <li key={item.id}>
              <strong>{item.cue}</strong>：
              {cloze && !revealed.has(item.id) ? (
                <><span> [已遮盖，先在脑中回想] </span><button type="button" className="m3-btn m3-btn--outlined m3-btn--sm"
                  onClick={() => setRevealed(p => new Set([...p, item.id]))}>翻看要点</button></>
              ) : (
                <>
                  <span className="tb-minefield-text"><MathText textbook text={item.text} /></span>
                  {cloze && <em>（仅自检回想，不影响掌握记录）</em>}
                </>
              )}
            </li>
          ))}</ul>
        )}
      </div>
      <div>
        <h4>个人易错与思维图钉（{pitfalls.length}）</h4>
        {loading && <p>正在读取你的个人易错点与思维图钉…</p>}
        {!pitfalls.length && !loading ? <p>当前章节暂无个人易错点或思维图钉。</p> : (
          <ul>{pitfalls.map(p => (
            <li key={p.id}>
              <strong>{p.cue}</strong>：<span className="tb-minefield-text"><MathText textbook text={p.text} /></span>
              {p.meta && <em className="tb-crystal-meta">（{p.meta}）</em>}
            </li>
          ))}</ul>
        )}
      </div>
    </section>
  );
}
