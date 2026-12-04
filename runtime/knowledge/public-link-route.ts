import { lookup as dnsLookup } from 'node:dns/promises';
import { cancelBody, readBoundedText } from '@mangekyo/executor-llm-transport';
import { sealCandidate, submitCandidate, type CandidateHooks } from '../../kernel/src/derivations/candidate.ts';
import { gatherSnapshot } from '../../kernel/src/derivations/gather.ts';
import { readCurrentSlotOutcome } from '../../kernel/src/derivations/revalidate.ts';
import {
  commandId, createCommandReadContext, createPropagationHooks, FactNotFoundError, FactReadDeniedError,
  type Db, type DbTransaction, type EffectReceipt, type LearnerId, type ReadTransaction, type SlotRef,
} from '../../kernel/src/host-api.ts';
import { runEffect } from '../../kernel/src/work/index.ts';
import { enqueueWork } from '../../kernel/src/work/todos.ts';
import publicLinkDeriver from '../../modules/capture/derivers/public-link.ts';
import { consumePublicLink, openPublicLink, publicLinkTextLimit, publicLinkWorkKey, type PublicLinkReadRequest, type PublicLinkTransport } from '../../modules/capture/public-link.ts';
import { captureSourceType, sourceEnvelope } from '../../modules/capture/source.ts';
import { endpointFactId, endpointRequestId, requestError } from '../host-core/endpoint-kit.ts';
import { stableId, studioLearner } from '../host-core/identity.ts';

export type PublicLinkRouteDeps = {
  readonly learner?: LearnerId;
  readonly transport?: PublicLinkTransport;
  readonly lookup?: (host: string) => Promise<readonly { readonly address: string }[]>;
  readonly hooks?: CandidateHooks;
};

export function isPrivateIp(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!;
  const m = ip.startsWith('::ffff:') ? ip.slice(7) : '';
  if (m) return /^[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(m) ? isPrivateIp(m.split(':').flatMap(x => [parseInt(x, 16) >> 8, parseInt(x, 16) & 255]).join('.')) : m.includes(':') || isPrivateIp(m);
  if (ip.includes(':')) return ip === '::' || ip === '::1' || /^(?:0*:){5,7}0*[01]?$/.test(ip) || /^(?:fc|fd|fe[89ab]|ff|64:ff9b:|100:|2001:db8:)/.test(ip);
  const p = ip.split('.').map(Number);
  const [a, b] = p;
  return p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255) || a === 0 || a === 10 || a === 127 || a! >= 224 || (a === 169 && b === 254) || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) || (a === 100 && b! >= 64 && b! <= 127) || (a === 198 && (b === 18 || b === 19));
}

async function assertPublicUrl(rawUrl: string, resolve: NonNullable<PublicLinkRouteDeps['lookup']>) {
  const u = (() => { try { return new URL(rawUrl); } catch { throw requestError(400, '链接格式无效。'); } })();
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || !host || host === 'localhost' || /\.(?:localhost|local|internal)$/.test(host)) throw requestError(403, '拒绝访问内网或受限地址。');
  const addrs = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':') ? [{ address: host }] : await resolve(host).catch(() => []);
  if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) throw requestError(403, '拒绝访问内网或受限地址。');
}

const defaultTransport: PublicLinkTransport = {
  recipient: 'studio:public-link',
  async readPublicText(href) {
    const res = await fetch(href, { redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(10_000), headers: { accept: 'text/html,text/plain;q=0.9' } });
    const ct = res.headers.get('content-type') ?? '';
    const blocked = (res.status >= 300 && res.status < 400) || [401, 403, 407, 429, 451].includes(res.status);
    if (blocked || !res.ok || (ct && !/^(?:text\/|application\/(?:xhtml|xml|json))/i.test(ct))) {
      return cancelBody(res).then(() => ({ status: blocked ? 'restricted' : res.ok ? 'unreadable' : 'failed' }));
    }
    const text = (await readBoundedText(res, publicLinkTextLimit))
      .replace(/html/i.test(ct) ? /<(?:head|script|style|noscript)\b[\s\S]*?<\/(?:head|script|style|noscript)>|<[^>]+>/gi : /(?!)/g, ' ')
      .replace(/\s+/g, ' ').trim();
    return text ? { status: 'readable', text } : { status: 'unreadable' };
  },
};

export async function handlePublicLinkRead(db: Db, input: Record<string, unknown>, deps: PublicLinkRouteDeps = {}) {
  if (input.intent !== undefined && input.intent !== 'read-link') throw requestError(400, '读取链接须由学习者明确请求。');
  if (input.purpose !== 'learning' && input.purpose !== 'teaching') throw requestError(input.purpose === 'storage' ? 403 : 400, '仅保存的链接不能抓取正文，请先授权学习用途。');
  const learner = deps.learner ?? studioLearner;
  const purpose = input.purpose;
  const resolve = deps.lookup ?? (h => dnsLookup(h, { all: true }));
  const transport = deps.transport ?? defaultTransport;
  const sourceId = endpointFactId(typeof input.sourceId === 'string' ? input.sourceId : '', '链接原件标识');
  const requestId = commandId(stableId('public-link', endpointRequestId(input)));
  const fact = await db.snapshot({ learner }, tx => createCommandReadContext(tx, purpose).fact(sourceId, { mode: 'following' }))
    .catch(e => { throw requestError(e instanceof FactNotFoundError ? 404 : e instanceof FactReadDeniedError ? 403 : 400, '链接原件不存在或未获准读取。'); });
  const source = fact.type === captureSourceType ? sourceEnvelope(fact.value) : null;
  if (source?.kind !== 'url' || !source.url) throw requestError(400, '目标原件不是公开链接。');
  await assertPublicUrl(source.url, resolve);
  const basis: PublicLinkReadRequest = { intent: 'read-link', learner, requestId, target: { id: fact.ref.id, rev: fact.ref.rev }, accessEpoch: fact.accessEpoch, purpose, recipient: transport.recipient };
  const readSource = (tx: ReadTransaction, b: PublicLinkReadRequest) => createCommandReadContext(tx, b.purpose).fact(b.target.id, { mode: 'following' }).catch(() => null);
  const resolveSource = (b: PublicLinkReadRequest) => db.snapshot({ learner }, tx => readSource(tx, b));
  const open = () => db.snapshot({ learner }, tx => openPublicLink({
    ...createCommandReadContext(tx, purpose),
    slot: async <V>(ref: SlotRef) => (await readCurrentSlotOutcome<V>(tx, ref, publicLinkDeriver.name, purpose)) ?? Promise.reject(new Error('missing')),
  }, basis, b => readSource(tx, b)));
  const hit = await open().catch(() => null);
  if (hit?.kind === 'value') return hit;
  const policy = { deriver: publicLinkDeriver.name, purpose, slot: { type: publicLinkDeriver.slot } };
  const work = await db.tx({ learner }, tx => tx.withLearnerWrite(tick => enqueueWork(tx, tick, { slotType: publicLinkDeriver.slot, slotKey: publicLinkWorkKey(basis), deriver: publicLinkDeriver.name })));
  const sealed = await sealCandidate(db, work, policy, await gatherSnapshot(db, { learner, purpose }, ctx => publicLinkDeriver.gather(ctx, basis)));
  if (sealed.kind !== 'sealed') throw requestError(409, '链接读取状态已变更，请重试。');
  const authorize = async (tx: DbTransaction) => {
    const live = await createCommandReadContext(tx, purpose).fact(basis.target.id, { mode: 'following' });
    if (live.ref.rev !== basis.target.rev || live.accessEpoch !== basis.accessEpoch) throw requestError(409, '链接原件版本或授权已变更。');
  };
  const receipts: EffectReceipt[] = (await Promise.all(sealed.plan.effects.map(async effect => {
    const r = await runEffect(db, { learner, ownerKind: 'derivation', ownerId: sealed.id, ...effect }, (_p, check) => consumePublicLink(effect, resolveSource, {
      recipient: transport.recipient,
      readPublicText: href => db.tx({ learner }, tx => check(tx).then(() => authorize(tx)))
        .then(() => assertPublicUrl(href, resolve).then(() => transport.readPublicText(href), () => ({ status: 'restricted' as const }))),
    }), authorize, { manifest: sealed.manifest });
    return r.kind === 'done' ? [{ ownerId: sealed.id, request: effect, state: 'done' as const, result: r.result }] : [];
  }))).flat();
  if ((await submitCandidate(db, work, policy, sealed.id, await publicLinkDeriver.derive({ ...(sealed.plan.data as PublicLinkReadRequest), receipts }), deps.hooks ?? createPropagationHooks([]))).kind !== 'effective') {
    throw requestError(409, '链接原件授权或版本在读取期间已变更。');
  }
  return open().catch(e => { throw requestError(409, e instanceof Error ? e.message : '链接读取状态已变更。'); });
}
