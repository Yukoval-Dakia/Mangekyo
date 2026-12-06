import { useState } from 'react';
import { useResource } from '../workspace';
import type { Body, Page, PageMinefieldInput } from './contract.ts';
import { blockTitle } from './outline.ts';

const KIND_LABEL: Partial<Record<Body['kind'], string>> = { formula: '公式锚点', table: '表格要点', text: '核心条目', reference: '关联旧作' };
const PITFALL_CUE = /易错|雷区|陷阱|错因|注意|易混/;

export function ExamMinefieldPanel({ page, pinned = false }: { readonly page: Page; readonly pinned?: boolean }) {
  const [clozeActive, setClozeActive] = useState(false);
  const [revealedIds, setRevealedIds] = useState<ReadonlySet<string>>(() => new Set());
  const path = page.minefield === undefined
    ? `/textbooks/${encodeURIComponent(page.id)}/minefield${pinned ? `?rev=${encodeURIComponent(String(page.rev))}` : ''}`
    : null;
  const remote = useResource<{ minefield?: PageMinefieldInput }>(path);
  const active = page.minefield ?? remote.data?.minefield;
  const loading = path !== null && !remote.data && !remote.error;
  const invariants: { id: string; cue: string; text: string }[] = [];
  const blockPitfalls: { id: string; cue: string; text: string }[] = [];
  for (const b of page.blocks) {
    const text = blockTitle(b.body).trim();
    if (!text) continue;
    const label = KIND_LABEL[b.body.kind] ?? '页面要点';
    if (PITFALL_CUE.test(text) || (b.body.kind === 'reference' && b.body.role === 'work')) blockPitfalls.push({ id: b.id, cue: `${label} #${blockPitfalls.length + 1}`, text });
    else if (b.body.kind === 'formula' || b.body.kind === 'table' || b.body.kind === 'text') invariants.push({ id: b.id, cue: `${label} #${invariants.length + 1}`, text });
  }
  const personal = [
    ...(active?.pitfalls ?? []).slice(0, 4).map(p => ({ id: `pit-${p.id}`, cue: p.title, text: p.detail })),
    ...(active?.thoughtPins ?? []).slice(0, 3).map(p => ({ id: `pin-${p.id}`, cue: '思维图钉', text: p.note })),
  ];
  const core = invariants.slice(0, 6);
  const pitfalls = [...personal, ...blockPitfalls.slice(0, Math.max(0, 6 - personal.length))];

  return (
    <section className="m3-card tb-minefield" aria-label="考前 5 秒个人雷区压缩视图">
      <header className="tb-actions">
        <div><strong>考前 5 秒压缩视图 · {page.title}</strong><p>纯只读极速唤醒卡（不会修改掌握度）；可手动开启原位遮盖抽背。</p></div>
        <button type="button" className="m3-btn m3-btn--outlined m3-btn--sm" onClick={() => { setClozeActive(v => !v); setRevealedIds(new Set()); }}>
          {clozeActive ? '退出遮盖抽背' : '开启原位遮盖抽背'}
        </button>
      </header>
      <div>
        <h4>核心签名与不变量（{core.length}）</h4>
        {!core.length ? <p>当前页暂无结构化核心条目。</p> : (
          <ul>{core.map(item => (
            <li key={item.id}>
              <strong>{item.cue}</strong>：
              {clozeActive && !revealedIds.has(item.id)
                ? <><span> [已遮盖，先在脑中提取] </span><button type="button" className="m3-btn m3-btn--outlined m3-btn--sm" onClick={() => setRevealedIds(p => new Set([...p, item.id]))}>显影自检</button></>
                : <><span>{item.text}</span>{clozeActive && <em>（已显影自检，不写入独立掌握）</em>}</>}
            </li>
          ))}</ul>
        )}
      </div>
      <div>
        <h4>高频雷区与注意项（{pitfalls.length}）</h4>
        {loading && <p>正在按显式授权读取个人雷区与思维图钉…</p>}
        {!pitfalls.length && !loading ? <p>当前页暂无已接入的个人错因、思维图钉或易错标注。</p> : <ul>{pitfalls.map(p => <li key={p.id}><strong>{p.cue}</strong>：{p.text}</li>)}</ul>}
      </div>
    </section>
  );
}
