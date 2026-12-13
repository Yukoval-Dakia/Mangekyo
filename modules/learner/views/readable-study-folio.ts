import { isRecord } from '@mangekyo/kernel';
import type { ThresholdAnthology } from './mastery-mirror.ts';
import { allows } from './memory-evidence.ts';
import { playbookValidUntil, type Playbook } from './playbook-values.ts';
import { isEph, isTomb, keepPb } from './season-molt.ts';

type Source = { readonly purpose: readonly string[]; readonly value: unknown };
type Note = Source & { author: string; text: string; recordedAt?: string };
type Method = Source & { id: string; proposal: Playbook };
type Directive = Source & { status: string; text: string; recordedAt?: string };
export type StudyFolioInput = {
  notes: readonly Note[];
  methods: readonly Method[];
  anthology: ThresholdAnthology;
  directives: readonly Directive[];
};

const privateUse = /^(?:turn[-_]only|save[-_]only|ephemeral[-_]24h)(?:$|:)/i;

// 同时检查授权集合和正文中的留存标记。解析领域对象前调用，避免解析器丢弃拒绝标记。
export function allowsFolioSource({ purpose, value }: Source, use: 'teaching' | 'background-research' = 'teaching') {
  if (!allows(purpose, use) || purpose.some(p => privateUse.test(p)) || isEph(purpose, value) || isTomb(value)) return false;
  if (!isRecord(value) || value.withdrawn || value.retracted || value.deleted) return false;
  return ![value.purposePreset, value.retention, value.privacyScope, value.purpose].flat().some(
    p => typeof p === 'string' && privateUse.test(p),
  );
}

// 只排印纯文本。遇到无法可靠拆分的链接、标识或标记，整条略去，以免改写原意或截断后留下指纹。
const technical = /蜕皮|胶囊|水位|sha[- ]?256|[a-z0-9]{26}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/iu;
const fields = /[a-zA-Z]{2,}_[a-zA-Z\d_]+|[a-z]+(?:Id|Ref|Epoch|Tick|Hash|Rev)s?\b|\b(?:ULID|UUID|purposePreset|muHat|probPositive)\b/u;
const links = /(?:[a-z][a-z\d+.-]{0,30}:\/|\/\/|(?:javascript|vbscript|data|mailto):|[\p{L}\d-]\.[a-z]{2,}\b|\]\s*\()/iu;
const identifiers =
  /\b(?:[a-z]{2,}-\d+|(?:fact|ref|strategy|playbook|item|block|paper|concept|attempt|anthology|cmd|entry|note)[-:#][\w-]+)/iu;
function prose(text: string) {
  const line = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  const check = line.normalize('NFKC');
  if (technical.test(check) || fields.test(check) || links.test(check) || identifiers.test(check)) return '';
  if (/<(?:\/?[a-z][a-z\d:-]*(?:\s[^<>]*)?\/?|![^<>]*)>|&#|\bscript\s*:/iu.test(check)) return '';
  return line.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/([\\`*_\[\]~|$])/gu, '\\$1')
    .replace(/^(#{1,6}|[-+])(?=\s|$)/u, '\\$1');
}

function dateOf(iso?: string) {
  if (!iso || !/^\d{4}-\d\d-\d\d(?:T|$)/.test(iso) || !Number.isFinite(Date.parse(iso))) return '';
  return new Date(iso).toISOString().slice(0, 10);
}

function section(title: string, lines: string[], empty: string) {
  return [`## ${title}`, ...(lines.length ? lines : [empty])].join('\n\n');
}

export function renderReadableStudyFolio({ notes, methods, anthology, directives }: StudyFolioInput) {
  const dates: string[] = [];
  const quotes = new Set<string>();
  for (const note of notes) {
    if (note.author !== 'learner' || !allowsFolioSource(note)) continue;
    const text = prose(note.text);
    if (!text) continue;
    dates.push(dateOf(note.recordedAt));
    quotes.add(`> ${text}`);
  }
  const crafts: string[] = [];
  for (const method of methods) {
    const { id, proposal: pb } = method;
    const expiry = playbookValidUntil(pb);
    if (!allowsFolioSource(method) || !keepPb({ id, status: pb.status, polarity: pb.polarity }) ||
        pb.status !== 'verified' || pb.polarity !== 'effective' ||
        pb.counterexamples.length || pb.lift?.verdict !== 'verified' || !(pb.lift.muHat > 0) ||
        (expiry && expiry <= anthology.asOf)) continue;
    const steps = pb.action_how.map(prose);
    if (!steps.length || !steps.every(Boolean)) continue;
    dates.push(dateOf(pb.lift.lastEvidenceAt));
    const trigger = pb.trigger_when.map(prose).find(Boolean);
    const heading = trigger || `做法 ${crafts.length + 1}`;
    const list = steps.map((step, i) => `${i + 1}. ${step}`).join('\n');
    crafts.push(`### ${heading}\n\n${list}`);
  }
  const passages: string[] = [];
  for (const { entries } of anthology.quarters) {
    for (const entry of entries) {
      const title = prose(entry.conceptTitle);
      const before = prose(entry.past.stuckExcerpt);
      const after = prose(entry.present.excerpt);
      const start = dateOf(entry.past.occurredAt);
      const end = dateOf(entry.present.occurredAt);
      if (!title || title === entry.conceptId || !before || !after || !start || !end) continue;
      dates.push(start, end);
      const note = entry.note && prose(entry.note);
      passages.push([`### ${title}`, `${start} · 当时卡在这里\n\n> ${before}`, `${end} · 后来独立做到了\n\n> ${after}`,
        ...(note ? [`我的感悟\n\n> ${note}`] : [])].join('\n\n'));
    }
  }
  const rules: string[] = [];
  for (const rule of directives) {
    if (rule.status !== 'active' || !allowsFolioSource(rule, 'background-research')) continue;
    const text = prose(rule.text);
    if (!text) continue;
    dates.push(dateOf(rule.recordedAt));
    rules.push(`- ${text}`);
  }
  const days = dates.filter(Boolean).sort();
  const first = days[0];
  const last = days.at(-1);
  const span = first === last ? first : `${first} 至 ${last}`;
  const title = span ? `学习手账 · ${span}` : '学习手账';
  const filename = span ? `学习手账-${span.replace(' 至 ', '至')}.md` : '学习手账.md';
  const markdown = [
    `# ${title}`,
    section('我的核心理解与亲手批注', [...quotes], '这里留给我想反复读的几句话。'),
    section('经实证有效的个人解题手艺', crafts, '等一种做法经过验证，再把它写在这里。'),
    section('本阶段跨过的门槛转折录', passages, '还没有可以前后对照的两次作答。'),
    section('我定下的长期学习规则', rules, '这一页留给以后想坚持的约定。'),
  ].join('\n\n');
  return { filename, markdown: markdown + '\n' };
}
