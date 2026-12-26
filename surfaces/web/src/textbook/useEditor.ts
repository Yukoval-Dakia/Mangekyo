import { useEffect, useRef, useState } from 'react';
import { api, apiFetch, formatLearnerError } from '../api';
import { useLiveResource } from '../ui/useLiveResource';
import { subscribeTakeawayChanges } from '../shared/takeaway-changes';
import { seenKey, type Address, type Block, type Edit, type Page, type QuickEdit } from './contract.ts';
import { useDogEars } from './useDogEars.ts';
import { pulseRows } from './pulse-projection.ts';

export type Draft = { conflictId?: string; base: number; seq: number; original: Block | null; edit: Edit };
export type ReceiptDetail = { category: string; seq: number; base: number; rev?: number; block: string };
type WirePage = Omit<Page, 'pulse'> & { kind: string; masteryPulse?: unknown };
const EDIT_CATEGORIES: Record<QuickEdit['kind'], string> = {
  learner_reflection_pin: '教材边注', rewrite: '改写', insert: '新增', move: '移动', delete_block: '删除',
};
const draftKey = (pageId: string) => 'mangekyo.textbook.' + JSON.stringify(['studio', pageId]);

function readDraft(pageId: string): Draft | null {
  const saved = localStorage.getItem(draftKey(pageId));
  if (saved === null) return null;
  const draft: Draft = JSON.parse(saved);
  if (!draft?.edit?.blockId || !Number.isSafeInteger(draft.seq) || !Number.isInteger(draft.base)) throw new Error('无法读取本机草稿');
  return draft;
}

function nextDraftSeq(pageId: string): number {
  const k = draftKey(pageId) + '.seq';
  const prior = localStorage.getItem(k);
  const seq = prior === null ? crypto.getRandomValues(new Uint32Array(1))[0]! * 1048576 : Number(prior) + 1;
  if (!Number.isSafeInteger(seq)) throw new Error('本机编辑序号无效');
  localStorage.setItem(k, String(seq));
  return seq;
}

async function readPage({ id, rev }: Pick<Address, 'id' | 'rev'>, reentry = false): Promise<Page> {
  const path = '/textbooks/' + encodeURIComponent(id) +
    (rev !== undefined ? '?rev=' + encodeURIComponent(rev) : reentry ? '?reentry=1' : '');
  const { masteryPulse, ...page } = await api<WirePage>(
    path,
    { cache: 'no-store' },
  );
  if (page.kind !== 'textbook') throw new Error('这是一份学习笔记，请从笔记入口打开。');
  if (rev === undefined) {
    try { localStorage.setItem(seenKey(id), String(page.rev)); } catch { /* ignore */ }
  }
  if (rev !== undefined || !masteryPulse) return page;
  return {
    ...page,
    pulse: {
      initial: pulseRows(page, masteryPulse),
      async read(signal: AbortSignal) {
        const cur = await api<WirePage>(path, { signal, cache: 'no-store' });
        return cur.kind === 'textbook' && cur.id === id && cur.rev === page.rev && cur.accessEpoch === page.accessEpoch
          ? pulseRows(cur, cur.masteryPulse) : new Map();
      },
    },
  };
}

async function revisePage(request: {
  id: string; expectedRev: number; clientEditSeq: number; edits: [QuickEdit]; conflictId?: string;
}) {
  const { id, clientEditSeq } = request;
  const res = await apiFetch('/api/textbooks/' + encodeURIComponent(id), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...request, requestId: `${id}-${clientEditSeq}` }),
  });
  const result = await res.json();
  if (res.status === 409 && result.current &&
    (result.originalEdit?.clientEditSeq === undefined || result.originalEdit.clientEditSeq === clientEditSeq)) {
    return { kind: 'conflict' as const, page: result.current as Page,
      conflictId: typeof result.conflictId === 'string' ? result.conflictId : undefined };
  }
  if (!res.ok) throw new Error(result.error || '教材保存失败。');
  if (result.id !== id || result.clientEditSeq !== clientEditSeq || result.expectedRev !== request.expectedRev) {
    throw new Error('教材保存回执与编辑不符。');
  }
  const cur = await readPage({ id }).catch(() => null);
  return { kind: 'saved' as const, page: cur && cur.rev === result.rev ? cur : await readPage({ id, rev: result.rev }) };
}

const nextSiblingId = (blocks: readonly Block[], orig: Block) => {
  const sibs = blocks.filter(b => b.parentId === orig.parentId);
  return sibs[sibs.findIndex(b => b.id === orig.id) + 1]?.id ?? null;
};

export function useEditor(address: Address) {
  const [page, show] = useState<Page | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const active = useRef<Draft | null>(null);
  const alive = useRef(true);
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [lastReceipt, receiptFor] = useState<ReceiptDetail | null>(null);
  const [notice, say] = useState('');
  const [refresh, retry] = useState(0);
  const [focus, setFocus] = useState('');
  const [undo, setUndo] = useState<{ rev: number; edit: Edit } | null>(null);
  const ready = page !== null;
  const pinned = address.rev !== undefined;
  const { id, rev } = address;
  const conflictPath = '/textbooks/' + encodeURIComponent(id) + '/conflicts';
  const conflicts = useLiveResource<{ id: string; drafts: Draft[] }>({
    path: conflictPath, enabled: !pinned && ready, requireFreshAccess: true,
  });
  const pendingDrafts = conflicts.data?.id === id && !draft ? conflicts.data.drafts : [];
  const reentry = !pinned && Boolean(address.warmStart);
  const conceptRead = useRef(0);
  const refreshConcepts = async () => {
    if (!alive.current) return;
    const request = ++conceptRead.current;
    const next = await readPage(rev === undefined ? { id } : { id, rev }, reentry).catch(() => null);
    if (!alive.current || request !== conceptRead.current) return;
    if (!next || next.id !== id || next.rev !== page?.rev || next.accessEpoch !== page.accessEpoch) {
      say('暂时没能更新知识点，请稍后再看。');
      return;
    }
    show(current => current?.rev === next.rev && current.accessEpoch === next.accessEpoch
      ? { ...current, linkedConcepts: next.linkedConcepts ?? [] } : current);
  };
  async function refreshAfterReview() {
    if (pinned || !page || active.current || lock.current) return;
    const next = await readPage({ id }, reentry).catch(() => null);
    if (!alive.current || active.current || lock.current || next?.id !== id) return;
    show(current => current && current.rev < next.rev ? next : current);
  }
  const dogEars = useDogEars(page, async () => {
    const next = await readPage({ id }, reentry).catch(() => null);
    if (!next?.elastic || !next.dogEaredMap || next.id !== id || next.rev !== page?.rev || next.accessEpoch !== page.accessEpoch) {
      say('折角显示未更新，请重新打开教材。');
      return;
    }
    const { elastic, dogEaredMap } = next;
    show(current => current?.rev === next.rev && current.accessEpoch === next.accessEpoch
      ? { ...current, elastic, dogEaredMap } : current);
  });
  const syncDraft = (value: Draft | null) => {
    active.current = value;
    setDraft(value);
  };

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    let current = true;
    show(null);
    void (async () => {
      try {
        const result = await readPage(rev === undefined ? { id } : { id, rev }, reentry);
        if (result.id !== id || (pinned && result.rev !== rev)) throw new Error('返回的教材版本不符');
        if (!current) return;
        syncDraft(pinned ? null : readDraft(id));
        show(result);
        say('');
      } catch (error) {
        if (!current) return;
        syncDraft(null);
        say(formatLearnerError(error, '暂时读不到这页教材，请重试。'));
      }
    })();
    return () => { current = false; };
  }, [id, rev, pinned, refresh, reentry]);

  useEffect(() => {
    if (pinned) return;
    let version = 0;
    const unsubscribe = subscribeTakeawayChanges(() => {
      const request = ++version;
      show(current => {
        if (!current?.elastic?.blocks) return current;
        const blocks = current.elastic.blocks.map(block => ({
          ...block, personalSediments: block.personalSediments?.filter(s => s.kind !== 'own_words') ?? [],
        }));
        return { ...current, elastic: { ...current.elastic, blocks } };
      });
      void readPage({ id }, reentry).then(next => {
        if (request !== version || !next.elastic) return;
        const elastic = next.elastic;
        show(current => current?.rev === next.rev && current.accessEpoch === next.accessEpoch ? { ...current, elastic } : current);
      }).catch(() => {});
    });
    return () => { version++; unsubscribe(); };
  }, [id, pinned, reentry]);

  const keep = (value: Draft | null) => {
    if (value) localStorage.setItem(draftKey(id), JSON.stringify(value));
    else if (readDraft(id)?.seq === active.current?.seq) localStorage.removeItem(draftKey(id));
    syncDraft(value);
  };
  const tryDraft = (fn: () => void, fallback: string) => {
    try { fn(); } catch (e) { say(formatLearnerError(e, fallback)); }
  };
  const stage = (edit: Edit, original: Block | null) => tryDraft(() => {
    const old = active.current;
    keep({ ...old, base: old?.base ?? page!.rev, seq: nextDraftSeq(id), original: old?.original ?? original, edit });
    say('草稿已存到本机');
  }, '暂时无法保存本机草稿。');

  async function commitRevision(opts: {
    base: number; seq: number; edit: QuickEdit; conflictId?: string; conflictMsg: string; mismatchMsg: string; errorMsg: string;
    onSaved: (nextPage: Page) => void;
  }): Promise<boolean> {
    lock.current = true;
    setBusy(true);
    try {
      const receipt = await revisePage({
        id, expectedRev: opts.base, clientEditSeq: opts.seq, edits: [opts.edit],
        ...(opts.conflictId && { conflictId: opts.conflictId }),
      });
      if (!alive.current) return false;
      if (receipt.page.id !== id || receipt.page.rev <= opts.base) throw new Error(opts.mismatchMsg);
      if (opts.edit.kind === 'learner_reflection_pin') receiptFor(null);
      else receiptFor({
        category: receipt.kind === 'conflict' ? '版本冲突' : EDIT_CATEGORIES[opts.edit.kind],
        seq: opts.seq, base: opts.base, rev: receipt.page.rev, block: opts.edit.blockId,
      });
      show(receipt.page);
      if (receipt.kind === 'conflict') {
        const latest = active.current;
        if (receipt.conflictId) conflicts.reload();
        if (receipt.conflictId && latest?.seq === opts.seq) {
          if (readDraft(id)?.seq === opts.seq) localStorage.removeItem(draftKey(id));
          syncDraft({ ...latest, conflictId: receipt.conflictId });
          say('冲突稿已仅供本人保存，请对照当前版。');
        } else say(opts.conflictMsg);
        return false;
      }
      if (opts.conflictId) conflicts.reload();
      opts.onSaved(receipt.page);
      return true;
    } catch (error) {
      if (alive.current && opts.edit.kind === 'learner_reflection_pin') retry(n => n + 1);
      if (alive.current) say(formatLearnerError(error, opts.errorMsg));
      return false;
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  }

  async function save() {
    const sent = active.current;
    if (!sent || lock.current || sent.base !== page?.rev || !ready || pinned) return;
    await commitRevision({
      base: sent.base, seq: sent.seq, edit: sent.edit, ...(sent.conflictId && { conflictId: sent.conflictId }),
      conflictMsg: '草稿已保留，请对照当前版', mismatchMsg: '回执版本不符，保留本机草稿',
      errorMsg: '暂时无法保存修改，本机草稿已保留。',
      onSaved: nextPage => {
        const orig = sent.original;
        const inverse: Edit | undefined = !orig ? undefined
          : sent.edit.kind === 'rewrite' ? { kind: 'rewrite', blockId: orig.id, body: orig.body }
          : sent.edit.kind === 'move'
            ? { kind: 'move', blockId: orig.id, parentId: orig.parentId, beforeId: nextSiblingId(page.blocks, orig) }
          : sent.edit.kind === 'delete_block'
            ? { kind: 'insert', blockId: orig.id, parentId: orig.parentId, beforeId: nextSiblingId(page.blocks, orig), body: orig.body }
            : undefined;
        setUndo(inverse ? { rev: nextPage.rev, edit: inverse } : null);
        const latest = active.current;
        if (latest?.seq === sent.seq) {
          keep(null);
          setFocus(sent.edit.blockId);
        } else if (latest && latest.edit.kind !== 'move' && latest.edit.kind !== 'delete_block') {
          keep({
            seq: latest.seq, base: nextPage.rev, original: nextPage.blocks.find(b => b.id === latest.edit.blockId) ?? null,
            edit: { kind: 'rewrite', blockId: latest.edit.blockId, body: latest.edit.body },
          });
        }
        say('已保存版本 ' + nextPage.rev);
      },
    });
  }

  async function quickCommit(nextEdit: QuickEdit, original: Block | null): Promise<boolean> {
    if (lock.current || !page || pinned) return false;
    return commitRevision({
      base: page.rev, seq: nextDraftSeq(id), edit: nextEdit,
      conflictMsg: '教材已有更新，请刷新后重试。', mismatchMsg: '回执版本不符',
      errorMsg: '暂时无法保存思维图钉，请重试。',
      onSaved: nextPage => {
        if (original && nextEdit.kind === 'rewrite') {
          setUndo({ rev: nextPage.rev, edit: { kind: 'rewrite', blockId: original.id, body: original.body } });
        }
        if (nextEdit.kind === 'learner_reflection_pin') return;
        say('已保存思维图钉 · 版本 ' + nextPage.rev);
      },
    });
  }

  useEffect(() => {
    if (!focus) return;
    document.getElementById('tb-' + focus)?.focus();
    setFocus('');
  }, [focus]);
  const edit = draft?.edit;
  const conflict = draft && page && page.rev !== draft.base;
  async function abandon() {
    if (lock.current || !draft) return;
    lock.current = true;
    setBusy(true);
    try {
      if (draft.conflictId) {
        const path = conflictPath + '/' + encodeURIComponent(draft.conflictId) + '/discard';
        const result = await api<{ id: string; conflictId: string }>(path, { method: 'POST', body: {} });
        if (result.id !== id || result.conflictId !== draft.conflictId) throw new Error('草稿回执不符。');
        conflicts.reload();
      }
      if (!alive.current || active.current !== draft) return;
      keep(null);
      setFocus(edit?.blockId ?? '');
      say('已采用当前版');
    } catch (error) {
      say(formatLearnerError(error, '暂时无法放弃草稿。'));
    } finally { lock.current = false; setBusy(false); }
  }
  const rebase = () => page && draft && edit && tryDraft(() => {
    keep({ ...draft, base: page.rev, seq: nextDraftSeq(id), original: page.blocks.find(b => b.id === edit.blockId) ?? null });
    say('已将本机草稿放到当前版，请核对后保存');
  }, '暂时无法对齐本机草稿。');

  return {
    pendingDrafts, restore: syncDraft, conflicts, refreshAfterReview,
    page, dogEars, draft, edit, ready, busy, pinned, conflict, lastReceipt, notice, undo,
    save, quickCommit, stage, abandon, rebase, refreshConcepts, reread: () => retry(n => n + 1),
  };
}
