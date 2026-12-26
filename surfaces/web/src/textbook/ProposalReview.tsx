import { useEffect, useState } from 'react';
import { subscribeDeletionWatermark } from '../deletion-watermark';
import { watchOriginal } from '../materials-v2/source-revision';
import { api, ApiError } from '../api';
import { Disclosure, useLiveResource } from '../ui';
import { ReadState, useResource } from '../workspace';
import { InlineDiffView } from '../ui/DeepWorkKit';
import { link, type Block } from './contract';
import { blockTitle } from './outline';
import { DiagramDiff } from './DiagramDiff';
import './proposal-review.css';

type Reference = { id: string; rev: number }; type Position = { block: Block; siblingIndex: number };
const states = { proposed: '待确认', applied: '已应用', reverted: '已撤回', rejected: '已拒绝', conflict: '版本冲突' };
type Summary = { proposalId: string; base: Reference; status: keyof typeof states; createdAtMs?: number;
  kind?: keyof typeof editLabels; index?: number; sourceTitle?: string };
const editLabels = { rewrite: '改写', insert: '新增', move: '移动', insert_after: '插入', replace_anchor: '替换片段', delete_block: '删除' };
type Item = { sticky?: boolean; edit: { kind: keyof typeof editLabels; blockId: string }; before: Position | null }
  & ({ state: 'ready'; after: Position | null } | { state: 'invalid'; reason: string });
type Quote = {
  id: string; title: string; position: string; priorRev: number; currentRev: number; changed: boolean;
  ambiguous?: boolean; currentExcerpt?: string; confirmation?: string;
};
type Proposal = Summary & { quote?: Quote; items: Item[]; blockIds: string[]; result: (Reference & { undo_token?: string }) | null };
type Props = { id: string; rev: number; proposalId: string; onDecision?: () => void };

const TTL_MS = 14 * 86_400_000;
const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function proposalCreatedAtMs(proposalId: string, explicitMs?: number | null): number | null {
  if (typeof explicitMs === 'number' && Number.isFinite(explicitMs) && explicitMs >= 0) return explicitMs;
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(proposalId)) return null;
  let ms = 0;
  for (const ch of proposalId.slice(0, 10)) ms = ms * 32 + ULID_ALPHABET.indexOf(ch);
  return ms >= Date.parse('2020-01-01T00:00:00Z') && ms <= Date.now() + 86_400_000 ? ms : null;
}
export const isProposalExpired = (id: string, explicitMs: number | null | undefined, nowMs: number) => {
  const created = proposalCreatedAtMs(id, explicitMs);
  return created !== null && nowMs - created > TTL_MS;
};

function proposalsPath(id: string) { return '/textbooks/' + encodeURIComponent(id) + '/proposals'; }
const keyOf = (item: Item) => item.edit.blockId;
function textOf(position: Position | null) {
  const body = position?.block.body;
  if (!body) return '';
  if (body.kind === 'mkx') return `标题　${body.title ?? '无'}\n摘要　${body.fallback}`;
  return blockTitle(body);
}
const reasonFor = (item: Item) => item.state === 'invalid' ? item.reason
  : item.edit.kind === 'insert' || item.edit.kind === 'insert_after' ? '同伴建议在这里补充一段新内容。'
  : item.edit.kind === 'delete_block' ? '同伴建议移除这一段，让正文更聚焦。'
  : item.edit.kind === 'move' ? '同伴建议调整这一段的位置。'
  : '同伴依据你最近的学习痕迹改写了这一段。';

function ProposalReview({ id, rev, proposalId, onDecision, onRead }: Props & { onRead: (state: Summary['status']) => void }) {
  const path = proposalsPath(id) + '/' + encodeURIComponent(proposalId);
  const resource = useLiveResource<Proposal>({ path, requireFreshAccess: true });
  const [choices, setChoices] = useState<Readonly<Record<string, 'accept' | 'keep'>>>({});
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [history, retain] = useState<string>();
  const [busy, pending] = useState(false);
  const [error, report] = useState('');
  const isValid = (v: Proposal) => v.proposalId === proposalId && v.base?.id === id && v.base.rev === rev
    && Object.hasOwn(states, v.status) && Array.isArray(v.items) && Array.isArray(v.blockIds)
    && (v.status !== 'applied' || (v.result?.id === id && v.result.rev > rev));
  const data = !resource.error && !resource.refreshing && resource.data && isValid(resource.data) ? resource.data : undefined;
  const quote = data?.quote;
  useEffect(() => {
    if (data) onRead(data.status);
  }, [data, onRead]);
  useEffect(() => quote?.id ? watchOriginal(quote.id, resource.reload) : undefined, [quote?.id, resource.reload]);
  const editable = data?.status === 'proposed' && !busy && !error;
  const canAccept = !quote?.changed || Boolean(history && history === quote.confirmation);
  function reload() {
    report('');
    retain(undefined);
    setChoices({});
    setActiveKey(null);
    resource.reload();
    onDecision?.();
  }
  const loadError = error || (resource.error || (!resource.refreshing && resource.data && !data) ? '无法读取这份教材建议。' : '');
  const items = data?.items ?? [];
  const expandedKey = activeKey && items.some(item => keyOf(item) === activeKey) ? activeKey : (items.find(i => !choices[keyOf(i)]) ?? items[0])?.edit.blockId;

  async function undo(result: NonNullable<Proposal['result']>) {
    if (!result.undo_token || busy) return;
    pending(true);
    report('');
    try {
      const receipt = await api<{ status: string; ref: Reference }>('/textbooks/' + encodeURIComponent(id) + '/undo', {
        method: 'POST', body: { undo_token: result.undo_token },
      });
      if (receipt.status !== 'reverted' || receipt.ref.id !== id ||
          !Number.isSafeInteger(receipt.ref.rev) || receipt.ref.rev <= result.rev) throw new Error('教材撤回回执不符。');
      reload();
    } catch (cause) {
      report(cause instanceof ApiError ? cause.message : '无法确认撤回结果，请重新读取。');
    } finally { pending(false); }
  }

  async function decide(item: Item, accept: boolean) {
    if (!editable || (accept && !canAccept)) return;
    const next = { ...choices, [keyOf(item)]: accept ? ('accept' as const) : ('keep' as const) };
    setChoices(next);
    const remaining = items.filter(row => !next[keyOf(row)]);
    setActiveKey(remaining[0] ? keyOf(remaining[0]) : keyOf(item));
    if (remaining.length > 0) return;
    pending(true);
    report('');
    try {
      const accepted = items.filter(row => next[keyOf(row)] === 'accept').map(keyOf);
      const body = { blockIds: accepted, ...(accepted.length && history ? { retainHistorical: history } : {}) };
      const result = await api<Proposal>(path, { method: 'POST', body });
      if (!isValid(result) || !['applied', 'rejected'].includes(result.status)) throw new Error('提议回执与教材版本不符。');
      setChoices({});
      resource.replace(result);
      onDecision?.();
    } catch (cause) {
      if (cause instanceof ApiError && [401, 403, 404, 409].includes(cause.status)) reload();
      else report(cause instanceof ApiError ? cause.message : '无法确认处理结果，请重新读取。');
    } finally { pending(false); }
  }

  return <section className="proposal-review" aria-label="教材修改建议">
    {loadError && <p role="alert">{loadError} <button className="text-button" onClick={reload}>重新读取</button></p>}
    {!data && !loadError && <p role="status">正在读取建议…</p>}
    {data && <><div role="status"><strong>{busy ? '正在核对提交结果…' : states[data.status]}</strong></div>
      {quote && <div>
        <p>摘自《{quote.title}》第 {quote.priorRev} 版 · {quote.position}</p>
        {quote.changed && <>
          <p>出处已更新到第 {quote.currentRev} 版。{quote.ambiguous ? '原句重复，无法确定位置。' : '未找到原句。'}
            原位置现为「{quote.currentExcerpt || '已无文字'}」。</p>
          <a href={'/materials/saved/' + encodeURIComponent(quote.id)}>回原件重新摘取</a>
          {editable && quote.confirmation && <label><input type="checkbox" checked={canAccept}
            onChange={event => retain(event.target.checked ? quote.confirmation : undefined)} />我已核对，保留历史原话</label>}
        </>}
      </div>}
      {data.status === 'conflict' && <p>教材已有更新。
        <button type="button" className="text-button" onClick={reload}>重读建议</button>{' '}
        <a href={'/textbooks/page' + link({ id })}>对照当前版</a>
      </p>}
      {items.map(item => data.status !== 'proposed' || keyOf(item) === expandedKey ? <section className="proposal-item" key={keyOf(item)}>
        <strong>{editLabels[item.edit.kind]}建议</strong>
        <InlineDiffView before={textOf(item.before)} after={item.state === 'ready' ? textOf(item.after) : ''} reason={reasonFor(item)}
          sticky={item.sticky || Boolean((item.before?.block as { sticky?: boolean } | undefined)?.sticky)}
          details={item.state === 'ready' && <DiagramDiff before={item.before?.block.body} after={item.after?.block.body} />}
          acceptLabel="采纳这一处" rejectLabel="保留我的原样"
          {...(editable ? { onReject: () => void decide(item, false),
            ...(item.state === 'ready' && canAccept ? { onAccept: () => void decide(item, true) } : {}) } : {})} />
        {data.status === 'proposed' && choices[keyOf(item)] && <p className="field-help">
          {choices[keyOf(item)] === 'accept' ? '已选择采纳' : '已选择保留原样'} · {busy || error ? '结果待核对' : '尚未提交'}
        </p>}
        {data.status !== 'proposed' && data.status !== 'conflict' && <p className="field-help">
          {data.blockIds.includes(keyOf(item)) ? (data.status === 'reverted' ? '这一处已撤回。' : '已采纳这一处。') : '已保留原样。'}
        </p>}
      </section> : null)}
      {data.status === 'proposed' && items.length > 1 && <div className="proposal-dots" role="tablist" aria-label="其余修改建议">
        {items.map((item, index) => <button key={keyOf(item)} type="button" role="tab" aria-selected={keyOf(item) === expandedKey}
          className={'proposal-dot' + (keyOf(item) === expandedKey ? ' proposal-dot-active' : '')}
          aria-label={`第 ${index + 1} 处修改建议`} onClick={() => setActiveKey(keyOf(item))} />)}
      </div>}
      {(data.status === 'applied' || data.status === 'reverted') && data.result && <>
        <a className="tonal-button" href={'/textbooks/page' + link({ id })}>打开当前教材</a>
        {data.status === 'applied' && !error && data.result.undo_token && (
          <button type="button" className="text-button" disabled={busy} onClick={() => void undo(data.result!)}>撤回本次采纳</button>
        )}
      </>}
    </>}</section>;
}

export function ProposalDetails({ label = '查看教材修改建议', state, ...props }: Props & {
  label?: string; state?: Summary['status'];
}) {
  const [open, toggle] = useState(false);
  const [observed, setObserved] = useState(state);
  useEffect(() => setObserved(state), [state, props.proposalId]);
  if (isProposalExpired(props.proposalId, null, Date.now())) return null;
  const summary = observed && !open ? `${label} · ${states[observed]}` : label;
  return <Disclosure className="proposal-details" onOpenChange={toggle} summary={summary}>
    {open && <ProposalReview key={props.proposalId} {...props} onRead={setObserved} />}
  </Disclosure>;
}

export function PageProposals({ id, onChange }: { id: string; onChange?: () => void }) {
  const list = useResource<{ proposals: Summary[] }>(proposalsPath(id));
  useEffect(() => subscribeDeletionWatermark(list.reload, true), [list.reload]);
  if (list.error || !list.data) return <ReadState resource={list} />;
  const visible = list.data.proposals.filter(p => !isProposalExpired(p.proposalId, p.createdAtMs ?? null, Date.now()));
  if (!visible.length) return null;
  return <section className="page-proposals"><h2>同伴修改建议</h2>
    {visible.map((p, i) => <ProposalDetails key={p.proposalId} id={id} rev={p.base.rev} proposalId={p.proposalId}
      label={`${i + 1}. ${p.sourceTitle ? '摘自《' + p.sourceTitle + '》' :
        (p.kind ? editLabels[p.kind] : '调整') + (p.index === undefined ? '段落' : '第 ' + (p.index + 1) + ' 段')}`} state={p.status}
      onDecision={() => { list.reload(); onChange?.(); }} />)}
  </section>;
}
