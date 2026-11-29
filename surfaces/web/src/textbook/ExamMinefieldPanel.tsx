import { useEffect, useMemo, useState } from 'react';
import type { Body, Page, PageMinefieldInput } from './contract.ts';
import { blockTitle } from './outline.ts';

function bodyText(body: Body): string {
  switch (body.kind) {
    case 'text':
      return body.text.trim();
    case 'formula':
      return body.latex.trim();
    case 'table':
      return body.rows.map((r) => r.join(' | ')).join(' ; ').trim();
    case 'image':
      return body.alt.trim();
    default:
      return blockTitle(body).trim();
  }
}

function kindLabel(kind: Body['kind']): string {
  switch (kind) {
    case 'formula':
      return '公式锚点';
    case 'table':
      return '表格要点';
    case 'text':
      return '核心条目';
    case 'reference':
      return '关联旧作';
    default:
      return '页面要点';
  }
}

const PITFALL_CUE = /易错|雷区|陷阱|错因|注意|易混/;

/**
 * A1 / N7.1 manual read-only 5-second Pre-Exam Minefield Compressed View + In-Place Cloze Anchor.
 * Never auto-switches mode, never leaks masked text in cloze mode, and never writes `observed` mastery.
 */
export function ExamMinefieldPanel({ page, pinned = false }: { readonly page: Page; readonly pinned?: boolean }) {
  const [clozeActive, setClozeActive] = useState(false);
  const [revealedIds, setRevealedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [fetchedMinefield, setFetchedMinefield] = useState<PageMinefieldInput | null>(null);
  const [loadingPersonal, setLoadingPersonal] = useState(false);

  useEffect(() => {
    setFetchedMinefield(null);
    if (page.minefield !== undefined || typeof fetch !== 'function') return;
    const ac = new AbortController();
    let alive = true;
    setLoadingPersonal(true);
    const query = pinned ? `?rev=${encodeURIComponent(String(page.rev))}` : '';
    fetch(`/api/textbooks/${encodeURIComponent(page.id)}/minefield${query}`, { signal: ac.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!alive || !data || typeof data !== 'object') return;
        const m = (data as { minefield?: PageMinefieldInput }).minefield;
        if (m && typeof m === 'object') setFetchedMinefield(m);
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setLoadingPersonal(false);
      });
    return () => {
      alive = false;
      ac.abort();
    };
  }, [page.id, page.rev, page.minefield, pinned]);

  const activeMinefield = page.minefield ?? fetchedMinefield ?? undefined;

  const items = useMemo(() => {
    const invariants: { id: string; cue: string; text: string }[] = [];
    const personalPitfalls = (activeMinefield?.pitfalls ?? []).slice(0, 4).map(pit => ({
      id: `pit-${pit.id}`, cue: pit.title, text: pit.detail,
    }));
    const personalPins = (activeMinefield?.thoughtPins ?? []).slice(0, 3).map(pin => ({
      id: `pin-${pin.id}`, cue: '思维图钉', text: pin.note,
    }));
    const blockPitfalls: { id: string; cue: string; text: string }[] = [];
    for (const block of page.blocks) {
      const text = bodyText(block.body);
      if (!text) continue;
      const isPitfall =
        PITFALL_CUE.test(text) ||
        (block.body.kind === 'reference' && block.body.role === 'work');
      if (isPitfall) {
        blockPitfalls.push({ id: block.id, cue: `${kindLabel(block.body.kind)} #${blockPitfalls.length + 1}`, text });
      } else if (block.body.kind === 'formula' || block.body.kind === 'table' || block.body.kind === 'text') {
        invariants.push({ id: block.id, cue: `${kindLabel(block.body.kind)} #${invariants.length + 1}`, text });
      }
    }
    const mergedPitfalls = [...personalPitfalls, ...personalPins, ...blockPitfalls.slice(0, Math.max(0, 6 - personalPitfalls.length - personalPins.length))];
    return { invariants: invariants.slice(0, 6), pitfalls: mergedPitfalls };
  }, [page.blocks, activeMinefield]);

  const reveal = (id: string) => {
    setRevealedIds((prev) => new Set([...prev, id]));
  };

  return (
    <section className="tb-minefield" aria-label="考前 5 秒个人雷区压缩视图">
      <header className="tb-actions">
        <div>
          <strong>考前 5 秒压缩视图 · {page.title}</strong>
          <p>纯只读极速唤醒卡（不会修改掌握度）；可手动开启原位遮盖抽背。</p>
        </div>
        <button
          type="button"
          onClick={() => {
            setClozeActive((v) => !v);
            setRevealedIds(new Set());
          }}
        >
          {clozeActive ? '退出遮盖抽背' : '开启原位遮盖抽背'}
        </button>
      </header>

      <div>
        <h4>核心签名与不变量（{items.invariants.length}）</h4>
        {items.invariants.length === 0 ? (
          <p>当前页暂无结构化核心条目。</p>
        ) : (
          <ul>
            {items.invariants.map((item) => {
              const hidden = clozeActive && !revealedIds.has(item.id);
              return (
                <li key={item.id}>
                  <strong>{item.cue}</strong>：
                  {hidden ? (
                    <>
                      <span> [已遮盖，先在脑中提取] </span>
                      <button type="button" onClick={() => reveal(item.id)}>
                        显影自检
                      </button>
                    </>
                  ) : (
                    <>
                      <span>{item.text}</span>
                      {clozeActive && <em>（已显影自检，不写入独立掌握）</em>}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div>
        <h4>高频雷区与注意项（{items.pitfalls.length}）</h4>
        {loadingPersonal && <p>正在按显式授权读取个人雷区与思维图钉…</p>}
        {items.pitfalls.length === 0 && !loadingPersonal ? (
          <p>当前页暂无已接入的个人错因、思维图钉或易错标注。</p>
        ) : (
          <ul>
            {items.pitfalls.map((p) => (
              <li key={p.id}>
                <strong>{p.cue}</strong>：{p.text}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
