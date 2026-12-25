import { isRecord } from '@mangekyo/kernel';
import { mapDollarMath } from '@mangekyo/presentation-runtime/mkx';
import type { ThresholdAnthology } from './mastery-mirror.ts';
import { allows } from './memory-evidence.ts';
import { playbookValidUntil, type Playbook } from './playbook-values.ts';
import { isEph, isTomb, keepPb } from './season-molt.ts';
import { learnerPreference } from '../facts/preference/values.ts';

type Source = { readonly purpose: readonly string[]; readonly value: unknown };
type Note = Source & { author: string; text: string; recordedAt?: string; personalTakeaway?: boolean };
type Method = Source & { id: string; proposal: Playbook };
type Directive = Source & { status: string; text: string; recordedAt?: string; id?: string; author?: string;
  source?: 'preference' | 'standing' };
export type StudyFolioInput = {
  notes: readonly Note[];
  methods: readonly Method[];
  anthology: ThresholdAnthology;
  directives: readonly Directive[];
  includePersonalTakeaways?: boolean;
};

const privateUse = /^(?:turn[-_]only|save[-_]only|ephemeral[-_]24h|temporary)(?:$|:)/i;

// 同时检查授权集合和正文中的留存标记。解析领域对象前调用，避免解析器丢弃拒绝标记。
export function allowsFolioSource(
  { purpose, value }: Source,
  use: 'teaching' | 'background-research' | 'storage' = 'teaching',
) {
  if (!allows(purpose, use) || purpose.some(p => privateUse.test(p)) || isEph(purpose, value) || isTomb(value)) {
    return false;
  }
  if (!isRecord(value) || value.withdrawn || value.retracted || value.deleted ||
      value.temporary === true || value.turnOnly === true) {
    return false;
  }
  return ![value.purposePreset, value.retention, value.privacyScope, value.purpose].flat().some(
    p => typeof p === 'string' && privateUse.test(p),
  );
}

function allowsLongTermRule(rule: Directive) {
  const { value } = rule;
  if (rule.status !== 'active' || !isRecord(value) || value.held || value.private || value.paused ||
      value.expired || value.validUntil || value.valid_until || value.expiresAt || value.ttl ||
      (value.status !== undefined && value.status !== 'active')) return false;
  if (rule.source !== 'preference') return allowsFolioSource(rule, 'background-research');
  if (rule.author !== 'learner' || !rule.id || !allowsFolioSource(rule) ||
      Object.keys(value).some(k => !['text', 'scope', 'tags', 'signals'].includes(k))) return false;
  try {
    const preference = learnerPreference(value);
    return !preference.tags.length && !Object.keys(preference.scope).length;
  } catch { return false; }
}

function isUnexpiredOrOpen(value: unknown, asOf: string) {
  if (value === null || value === undefined) return true;
  if (typeof value !== 'string') return false;
  const deadline = Date.parse(value);
  const now = Date.parse(asOf);
  return Number.isFinite(deadline) && Number.isFinite(now) && deadline > now;
}

// 仅在本人显式勾选导出学习手账时放行已核验的本人置顶自留口诀；不放宽普通仅存储记录或教学用途。
export function allowsFolioPersonalTakeaway(note: Note, asOf: string) {
  if (note.author !== 'learner' || !allowsFolioSource(note, 'storage')) return false;
  const { value } = note;
  if (!isRecord(value)) return false;
  if (
    value.version !== 1 || value.origin !== 'learner' || value.authority !== 'directive' ||
    value.category !== 'claim' || value.sticky !== true ||
    (value.action !== 'remember' && value.action !== 'correct') ||
    typeof value.text !== 'string' || !value.text.trim() ||
    !Array.isArray(value.evidence_refs) || value.evidence_refs.length !== 0
  ) {
    return false;
  }
  if (!isRecord(value.scope) || value.scope.kind !== 'object' || !isRecord(value.scope.anchor)) return false;
  return isUnexpiredOrOpen(value.valid_until, asOf) && isUnexpiredOrOpen(value.ttl, asOf);
}

// 只排印纯文本与可验证的数学公式。无法可靠拆分的链接、标识或标记整条略去，
// 以免改写原意或截断后留下指纹。
const technical = /蜕皮|胶囊|水位|sha[- ]?256|[a-z0-9]{26}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/iu;
const fields = /[a-z]+(?:Id|Ref|Epoch|Tick|Hash|Rev)s?\b|\b(?:ULID|UUID|purposePreset|muHat|probPositive)\b/u;
// 内部字段是词段相连的 snake_case；数字与单字母下标属于科学记号。
const snakeFields = /[a-z]{2,}(?:_[a-z]{2,}[a-z0-9]*)+|[A-Z]{2,}(?:_[A-Z]{2,}[A-Z0-9]*)+|__[A-Za-z0-9_]+/;
const links = /(?:[a-z][a-z\d+.-]{0,30}:\/|\/\/|(?:javascript|vbscript|data|mailto):|[\p{L}\d-]\.[a-z]{2,}\b|\]\s*\()/iu;
const identifiers =
  /\b(?:[a-z]{2,}-\d+|(?:fact|ref|strategy|playbook|item|block|paper|concept|attempt|anthology|cmd|entry|note)[-:#][\w-]+)/iu;
const htmlOrScript = /<(?:\/?[a-z][a-z\d:-]*(?:\s[^<>]*)?\/?|![^<>]*)>|&#|\bscript\s*:/iu;
const entity = /&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]+);/iu;
const mathCommands = new Set(`
  frac dfrac tfrac sqrt binom overline underline vec overrightarrow hat widehat bar dot ddot tilde widetilde
  overbrace underbrace boxed overset underset stackrel phantom vphantom hphantom
  times div cdot ast star circ bullet pm mp oplus otimes le leq ge geq ne neq lt gt approx equiv sim simeq
  cong propto parallel perp in notin ni subset subseteq supset supseteq cup cap setminus emptyset varnothing
  forall exists nexists neg not land lor wedge vee Rightarrow Leftarrow Leftrightarrow implies impliedby iff
  to gets rightarrow leftarrow leftrightarrow longrightarrow longleftarrow longleftrightarrow
  Longrightarrow Longleftarrow Longleftrightarrow mapsto uparrow downarrow xrightarrow xleftarrow
  updownarrow nearrow searrow lim sum prod int iint iiint oint partial nabla infty sin cos tan cot sec csc
  arcsin arccos arctan sinh cosh tanh log ln lg exp max min sup inf det gcd lcm mod bmod pmod operatorname
  mathop mathrel mathbin mathord
  alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi
  chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega varphi varepsilon vartheta varrho
  varsigma varpi varkappa
  left right middle big Big bigg Bigg bigl bigr Bigl Bigr biggl biggr Biggl Biggr langle rangle lvert rvert
  lVert rVert lfloor rfloor lceil rceil vert Vert mid lbrace rbrace lbrack rbrack llbracket rrbracket
  text textrm textbf textit textsf texttt textnormal mathrm mathbf mathit mathsf mathtt mathbb mathcal
  mathfrak mathscr boldsymbol bm rm bf it displaystyle textstyle scriptstyle scriptscriptstyle limits nolimits
  quad qquad enspace thinspace medspace thickspace negthinspace hspace vspace cr newline begin end
  ldots cdots vdots ddots dots prime hbar ell Re Im aleph imath jmath angle triangle square diamond bot top
  vdash models because therefore leqslant geqslant lesssim gtrsim ll gg doteq
`.trim().split(/\s+/u));
const mathEscapes = new Set([
  '\\', ',', ';', ':', '!', ' ', '{', '}', '%', '_', '&', '|', '~', '^', "'", '"', '=', '.', '`',
]);
const mathEnvironments = new Set([
  'aligned', 'align', 'align*', 'alignedat', 'gathered', 'gather', 'gather*', 'cases', 'rcases', 'matrix',
  'pmatrix', 'bmatrix', 'Bmatrix', 'vmatrix', 'Vmatrix', 'smallmatrix', 'array', 'split', 'subarray',
]);

function checkMath(span: string): 'ok' | 'unsafe' | 'malformed' {
  const width = span.startsWith('$$') ? 2 : 1;
  const close = '$'.repeat(width);
  if (!span.endsWith(close)) return 'malformed';
  const tex = span.slice(width, -width);
  if (!tex.trim()) return 'malformed';
  const check = span.normalize('NFKC');
  // 忽略 LaTeX 命令名，并还原转义下划线后再查内部字段。
  const fieldCheck = check.replace(/\\[a-zA-Z]+/g, ' ').replace(/\\_/g, '_');
  if (/[$#]/.test(tex) || technical.test(check) || links.test(check) || identifiers.test(check) ||
      fields.test(check) || snakeFields.test(fieldCheck) || htmlOrScript.test(check) ||
      entity.test(check)) return 'unsafe';
  let depth = 0;
  let env: string[] = [];
  for (let i = 0; i < tex.length; i++) {
    const ch = tex[i]!;
    if (ch === '\\') {
      const next = tex[i + 1];
      if (next === undefined) return 'malformed';
      if (/[a-zA-Z]/.test(next)) {
        const name = /^[a-zA-Z]+/.exec(tex.slice(i + 1))![0];
        i += name.length;
        if (name === 'begin' || name === 'end') {
          const group = /^\{([a-zA-Z*]+)\}/.exec(tex.slice(i + 1));
          if (!group || !mathEnvironments.has(group[1]!)) return 'unsafe';
          if (name === 'begin') env.push(group[1]!);
          else if (env.pop() !== group[1]) return 'malformed';
          i += group[0].length;
        } else if (!mathCommands.has(name)) return 'unsafe';
      } else {
        if (!mathEscapes.has(next)) return 'unsafe';
        i++;
      }
      continue;
    }
    if (ch === '{') {
      if (++depth > 32) return 'malformed';
    } else if (ch === '}') {
      if (--depth < 0) return 'malformed';
    } else if (ch === '%' || ch === '#' || ch === '$') {
      return 'unsafe';
    } else if (ch === '&' && !env.length) {
      return 'malformed';
    }
  }
  return depth === 0 && env.length === 0 ? 'ok' : 'malformed';
}

function escapeProse(part: string): string | null {
  if (!part) return '';
  if (snakeFields.test(part.normalize('NFKC'))) return null;
  return part.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/([\\`*_\[\]~|$])/gu, '\\$1');
}

function prose(text: string) {
  const line = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  const check = line.normalize('NFKC');
  if (technical.test(check) || fields.test(check) || links.test(check) || identifiers.test(check) ||
      htmlOrScript.test(check)) return '';
  let rejected = false;
  const rendered = mapDollarMath(line, plain => {
    const escaped = escapeProse(plain);
    if (escaped === null) rejected = true;
    return escaped ?? '';
  }, span => {
    const verdict = checkMath(span);
    if (verdict === 'ok') return span;
    if (verdict === 'malformed') {
      const escaped = escapeProse(span);
      if (escaped === null) rejected = true;
      return escaped ?? '';
    }
    rejected = true;
    return '';
  }).join('');
  if (rejected) return '';
  return rendered.replace(/^(#{1,6}|[-+])(?=\s|$)/u, '\\$1');
}

function dateOf(iso?: string) {
  if (!iso || !/^\d{4}-\d\d-\d\d(?:T|$)/.test(iso) || !Number.isFinite(Date.parse(iso))) return '';
  return new Date(iso).toISOString().slice(0, 10);
}

function section(title: string, lines: string[], empty: string) {
  return [`## ${title}`, ...(lines.length ? lines : [empty])].join('\n\n');
}

export function renderReadableStudyFolio({
  notes, methods, anthology, directives, includePersonalTakeaways = false,
}: StudyFolioInput) {
  const dates: string[] = [];
  const quotes = new Set<string>();
  for (const note of notes) {
    if (note.author !== 'learner') continue;
    const allowed = note.personalTakeaway
      ? Boolean(includePersonalTakeaways && allowsFolioPersonalTakeaway(note, anthology.asOf))
      : allowsFolioSource(note);
    if (!allowed) continue;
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
  const seenRules = new Set<string>();
  for (const rule of directives) {
    if (!allowsLongTermRule(rule) || (rule.id && seenRules.has(rule.id))) continue;
    const text = prose(rule.text);
    if (!text) continue;
    if (rule.id) seenRules.add(rule.id);
    dates.push(dateOf(rule.recordedAt));
    const label = rule.source === 'preference' ? '学习偏好 · ' : rule.source === 'standing' ? '教研嘱托 · ' : '';
    rules.push(`- ${label}${text}`);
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
    section('我定下的长期学习规则', rules, '这里收录本人确认、可用于教学的通用学习偏好和已授权后台教研的有效长期嘱托。'),
  ].join('\n\n');
  return { filename, markdown: markdown + '\n' };
}
