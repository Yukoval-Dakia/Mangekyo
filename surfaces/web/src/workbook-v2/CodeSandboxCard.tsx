import { PressureEditor } from '../studio-critique/PressureEditor';
import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { formatLearnerError } from '../api.ts';
import {
  isRecord, parseStructuredBankAnswerRows, readArray, readBoolean, readNumber, readSafeInt, readStringList, readTrimmed, safeParseJson,
} from '../shared/safe-values.ts';
import { assessmentNote } from '../learning-labels.ts';
import { ProcessTraceAnchorPill, type CodeTraceSource } from '../ui/ProcessTraceAnchorPill';
import { Button, Chip } from '../ui';
import { openDeskLens, type BacktraceLensPayload } from '../shell/desk-lens-events.ts';
import { CodeTemplateEditor, type CodeTemplate } from './CodeTemplateEditor.tsx';
import { extractBankSchemaSlots, replaceBankAnswerRow } from './sitting-draft.ts';
import type { CodeCaseOutcomeWire, CodeCaseStatusWire, CodeLanguageWire, CodePublicSampleResult, CodeSandboxResultWire, CodeTraceFrameWire, FocusedQuestion } from './types.ts';

export type CodeQuestionSpec = {
  readonly language: CodeLanguageWire; readonly slotId: string; readonly path: string;
  readonly plainTextWire: boolean; readonly starterCode: string; readonly template?: CodeTemplate;
  readonly timeLimitMs?: number | undefined; readonly memoryLimitMb?: number | undefined;
  readonly testCaseCount?: number | undefined;
};
const LANGUAGE_LABELS: Readonly<Record<CodeLanguageWire, string>> = { python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript' };
const LANGUAGE_ALIASES: Readonly<Record<string, CodeLanguageWire>> = {
  python: 'python', py: 'python', python3: 'python',
  javascript: 'javascript', js: 'javascript', node: 'javascript',
  typescript: 'typescript', ts: 'typescript',
};
const CASE_STATUS_LABELS: Readonly<Record<CodeCaseStatusWire, string>> = {
  passed: '通过', failed: '未通过', timeout: '超时', runtime_error: '运行错误',
  syntax_error: '语法错误', output_limit_exceeded: '输出超限', missing: '未执行/缺失',
};
const PROJECTION_STATE_LABELS = { scored: '测试已评分', partial: '部分用例完成', ungradable: '暂无法评分' } as const;
const DEFAULT_QUALITATIVE_REASON = '代码风格建议仅供参考，不计入掌握度。';
const INDENT_BUTTONS: readonly ['indent' | 'outdent', string, string][] = [['indent', '增加两空格缩进', '+ 缩进'], ['outdent', '减少两空格缩进', '− 反缩进']];
const resolveLanguage = (raw: unknown): CodeLanguageWire | undefined => {
  const key = readTrimmed(raw)?.toLowerCase(); return key ? LANGUAGE_ALIASES[key] : undefined;
};
const pickNum = (...vals: unknown[]) => {
  for (const v of vals) { const n = readNumber(v); if (n !== undefined) return n; }
  return undefined;
};
const formatTraceVal = (value: unknown): string => {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch { return String(value); }
};
export function detectCodeQuestion(question: FocusedQuestion): CodeQuestionSpec | null {
  if (question.kind !== 'bank') return null;
  const sandbox = isRecord(question.codeSandbox) ? question.codeSandbox : null;
  if (
    typeof sandbox?.templateCode === 'string' && typeof sandbox.slotId === 'string' && typeof sandbox.path === 'string' &&
    Array.isArray(sandbox.slotIds) && sandbox.slotIds.length > 0 && sandbox.slotIds.every((id): id is string => typeof id === 'string')
  ) {
    const { slotId, path, templateCode, slotIds } = sandbox;
    return { language: 'python', slotId, path, plainTextWire: false, starterCode: '', template: { slotId, path, templateCode, slotIds } };
  }
  const suite = isRecord(question.codeTestSuite) ? question.codeTestSuite : null;
  const schema = extractBankSchemaSlots(question.responseSchema);
  const rootHasCode = Boolean(schema.rootSchemaVersion?.toLowerCase().includes('code'));
  const codeSlot = schema.slots.find(s =>
    (s.slotId.toLowerCase().includes('code') || Boolean(s.schemaVersion?.toLowerCase().includes('code')) || rootHasCode) &&
    s.fields.some(f => f.kind === 'text'),
  );
  if (question.codeSandbox !== true && !sandbox && !readTrimmed(question.codeLanguage) && !suite && !codeSlot) return null;
  const slot = codeSlot ?? schema.slots.find(s => s.fields.some(f => f.kind === 'text'));
  const textField = slot?.fields.find(f => f.kind === 'text' && f.path === '') ?? slot?.fields.find(f => f.kind === 'text');
  const path = typeof sandbox?.path === 'string' ? sandbox.path : (textField?.path ?? '');
  const limits = isRecord(suite?.limits) ? suite.limits : null;
  const onlyRootText = schema.slots.length === 1 && schema.slots[0]!.fields.length === 1 &&
    schema.slots[0]!.fields[0]!.path === '' && schema.slots[0]!.fields[0]!.kind === 'text';
  return {
    language: resolveLanguage(sandbox?.language) ?? resolveLanguage(question.codeLanguage) ?? resolveLanguage(suite?.language) ?? 'python',
    slotId: readTrimmed(sandbox?.slotId) ?? slot?.slotId ?? 'code',
    path,
    starterCode: [sandbox?.starterCode, question.starterCode, suite?.starterCode].find((v): v is string => typeof v === 'string') ?? '',
    plainTextWire: path === '' && (onlyRootText || schema.slots.length === 0),
    timeLimitMs: pickNum(sandbox?.timeLimitMs, limits?.timeoutMs, suite?.timeLimitMs),
    memoryLimitMb: pickNum(sandbox?.memoryLimitMb, limits?.memoryMb, suite?.memoryLimitMb),
    testCaseCount: readSafeInt(sandbox?.testCaseCount) ?? (Array.isArray(suite?.cases) ? suite.cases.length : undefined),
  };
}
function decodeCodeBankAnswer(raw: string | null | undefined, slotId: string, path: string): string | null {
  if (typeof raw !== 'string') return null; if (!raw) return '';
  const rows = parseStructuredBankAnswerRows(raw); if (rows === null) return raw;
  const isText = (row?: (typeof rows)[number]) => Boolean(row && row.value.kind === 'text' && typeof row.value.value === 'string');
  const matched = rows.find(r => r.slotId === slotId && r.path === path && isText(r))
    ?? rows.find(r => r.slotId === slotId && isText(r))
    ?? (rows.length === 1 && isText(rows[0]) ? rows[0] : undefined);
  return matched ? (matched.value.value as string) : '';
}
export function normalizeCodeSandboxResult(raw: CodeSandboxResultWire | unknown) {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.executorKind !== 'string' && !Array.isArray(raw.caseOutcomes) && !Array.isArray(raw.results) &&
    typeof raw.passedCount !== 'number' && typeof raw.compileError !== 'string' &&
    !Array.isArray(raw.qualitativeDimensions) && !Array.isArray(raw.traceFrames)
  ) return null;
  const verifiedIsolatedExecutor = raw.executorKind === 'isolated-code-sandbox';
  const caseOutcomes = readArray<CodeCaseOutcomeWire>(Array.isArray(raw.caseOutcomes) ? raw.caseOutcomes : raw.results, entry => {
    if (!isRecord(entry) || typeof entry.caseId !== 'string' || !entry.caseId) return null;
    const status: CodeCaseStatusWire = typeof entry.status === 'string' && Object.hasOwn(CASE_STATUS_LABELS, entry.status)
      ? (entry.status as CodeCaseStatusWire) : entry.passed === true ? 'passed' : 'failed';
    const hidden = readBoolean(entry.hidden, false); const durationMs = readNumber(entry.durationMs);
    return {
      caseId: entry.caseId, hidden, weight: readNumber(entry.weight) ?? 1, passed: readBoolean(entry.passed, status === 'passed'), status,
      ...(durationMs !== undefined ? { durationMs } : {}),
      // Never expose stderr or diagnostic for hidden test cases.
      ...(!hidden && typeof entry.stderr === 'string' && entry.stderr ? { stderr: entry.stderr } : {}),
      ...(!hidden && typeof entry.diagnostic === 'string' && entry.diagnostic ? { diagnostic: entry.diagnostic } : {}),
    };
  });
  const hiddenCaseIds = new Set(caseOutcomes.filter(c => c.hidden).map(c => c.caseId));
  // Defense-in-depth: never expose trace frames belonging to hidden test cases.
  const traceFrames = readArray<CodeTraceFrameWire>(raw.traceFrames, entry => {
    if (!isRecord(entry) || typeof entry.caseId !== 'string' || !entry.caseId.trim() || hiddenCaseIds.has(entry.caseId)) return null;
    const line = readSafeInt(entry.line, 1); const event = readTrimmed(entry.event);
    return line !== undefined && event && isRecord(entry.variables) ? { caseId: entry.caseId.trim(), line, event, variables: entry.variables } : null;
  });
  const qualitativeDimensions = readArray<{ readonly dimension: string; readonly reason: string }>(raw.qualitativeDimensions, entry => {
    const dimension = typeof entry === 'string' ? readTrimmed(entry) : isRecord(entry) ? readTrimmed(entry.dimension) : undefined;
    const reason = (isRecord(entry) ? readTrimmed(entry.reason) : undefined) ?? DEFAULT_QUALITATIVE_REASON;
    return dimension ? { dimension, reason } : null;
  });
  const nonNeg = (v: unknown) => { const n = readNumber(v); return n !== undefined ? Math.max(0, Math.round(n)) : undefined; };
  const totalCount = nonNeg(raw.totalCount) ?? caseOutcomes.length;
  const passedCount = nonNeg(raw.passedCount) ?? caseOutcomes.filter(c => c.passed).length;
  const timedOut = raw.timedOut === true || caseOutcomes.some(c => c.status === 'timeout');
  const diagnostic = readTrimmed(raw.compileError);
  const parsed = safeParseJson(diagnostic);
  const compileError = isRecord(parsed) ? readTrimmed(parsed.detail) ?? '请检查代码的语法和缩进。' : diagnostic;
  const state: 'scored' | 'partial' | 'ungradable' = raw.state === 'scored' || raw.state === 'partial' || raw.state === 'ungradable'
    ? raw.state : !verifiedIsolatedExecutor || totalCount === 0 ? 'ungradable' : passedCount === totalCount ? 'scored' : 'partial';
  const verdict: 'passed' | 'failed' | 'unknown' = raw.verdict === 'passed' || raw.verdict === 'failed' || raw.verdict === 'unknown'
    ? raw.verdict : timedOut || compileError !== undefined || totalCount === 0 ? 'unknown' : passedCount === totalCount ? 'passed' : 'failed';
  return {
    verifiedIsolatedExecutor, state, passedCount, totalCount, verdict, timedOut, compileError, missingCaseIds: readStringList(raw.missingCaseIds),
    caseOutcomes, traceFrames, qualitativeDimensions, abstainReason: readTrimmed(raw.abstainReason),
    breakpointLine: readSafeInt(raw.breakpointLine, 1), minimalFailingCaseId: readTrimmed(raw.minimalFailingCaseId),
    earned: readNumber(raw.earned), maximum: readNumber(raw.maximum),
    totalDurationMs: pickNum(raw.totalDurationMs, raw.durationMs), peakMemoryMb: readNumber(raw.peakMemoryMb),
  };
}
// 与后端 selectMinimalFailingCounterexample 同序的客户端兜底：优先消费后端选定结果；无输入字节时按帧数 → 用例顺序。
export function selectMinimalFailingCaseId(result: NonNullable<ReturnType<typeof normalizeCodeSandboxResult>>): string | null {
  if (result.verdict === 'unknown') return null;
  const chosen = result.minimalFailingCaseId;
  if (chosen && result.caseOutcomes.some(c => c.caseId === chosen && !c.hidden && !c.passed)) return chosen;
  let best: { readonly id: string; readonly frames: number } | null = null;
  for (const item of result.caseOutcomes) {
    if (item.hidden || item.passed || item.status === 'missing' || item.status === 'timeout' || item.status === 'syntax_error') continue;
    const frames = result.traceFrames.filter(f => f.caseId === item.caseId).length;
    if (!best || frames < best.frames) best = { id: item.caseId, frames };
  }
  return best?.id ?? null;
}
// 向同伴提问：只带真实断点行与变量快照，明确禁止完整修复代码（防代写守卫）。
export function buildBreakpointCompanionPayload(input: {
  readonly sourceCode?: string | undefined; readonly line?: number | undefined; readonly caseId?: string | undefined;
  readonly variables?: Readonly<Record<string, unknown>> | undefined; readonly reason?: string | undefined;
}): BacktraceLensPayload {
  const codeLine = input.line !== undefined ? input.sourceCode?.split('\n')[input.line - 1]?.trim() : undefined;
  const vars = Object.entries(input.variables ?? {}).map(([k, v]) => `${k} = ${formatTraceVal(v)}`).join('；');
  const prompt = [
    `沙箱真实执行停在第 ${input.line ?? '?'} 行${input.caseId ? `（最小失败反例 ${input.caseId}）` : ''}${codeLine ? `：${codeLine}` : ''}`,
    vars ? `此时局部变量快照：${vars}` : '该帧未记录局部变量。',
    input.reason ? assessmentNote(input.reason) : '请帮我理解这一行，而不是替我改写。',
    '请只给同侪观察与排查线索，绝不给出完整可复制修复代码。',
  ].join('\n');
  return { title: '带着这一行问同伴', prompt, anchorText: codeLine, summary: '会附上这一行的运行情况。代码风格不计入掌握度。' };
}
export function PythonTraceStepper({ frames, sourceCode, heading = '逐行变量轨迹', subtitle, breakpointLine, anchor, onAskCompanion }: {
  readonly anchor?: CodeTraceSource | undefined;
  readonly frames: readonly CodeTraceFrameWire[]; readonly sourceCode?: string | undefined;
  readonly heading?: string | undefined; readonly subtitle?: string | undefined; readonly breakpointLine?: number | undefined;
  readonly onAskCompanion?: ((frame: CodeTraceFrameWire | undefined) => void) | undefined;
}) {
  const caseIds = useMemo(() => [...new Set(frames.map(f => f.caseId))], [frames]);
  const [selectedCase, setSelectedCase] = useState<string>(() => caseIds[0] ?? '');
  const activeCase = caseIds.includes(selectedCase) ? selectedCase : (caseIds[0] ?? '');
  const caseFrames = useMemo(() => frames.filter(f => f.caseId === activeCase), [frames, activeCase]);
  const [step, setStep] = useState(0);
  if (!caseFrames.length) return null;
  const idx = Math.min(step, caseFrames.length - 1);
  const frame = caseFrames[idx]!;
  const prevFrame = idx > 0 ? caseFrames[idx - 1] : undefined;
  const sourceLines = sourceCode ? sourceCode.split('\n') : [];
  const winStart = sourceLines.length <= 12 ? 0 : Math.max(0, frame.line - 4);
  const winEnd = sourceLines.length <= 12 ? sourceLines.length : Math.min(sourceLines.length, winStart + 8);
  const entries = Object.entries(frame.variables);
  const jumpToException = () => {
    if (breakpointLine !== undefined) {
      const exact = caseFrames.findIndex(f => f.line === breakpointLine);
      if (exact >= 0) return setStep(exact);
      let nearest = -1;
      caseFrames.forEach((f, i) => { if (f.line <= breakpointLine) nearest = i; });
      if (nearest >= 0) return setStep(nearest);
    }
    setStep(caseFrames.length - 1);
  };
  return (
    <section className="wbv2-code-zone wbv2-trace-stepper" aria-label={heading}>
      <div className="wbv2-code-head">
        <h4>{heading}</h4>
        <div className="wbv2-code-meta">
          <Chip tone="sage" className="tnum">第 {idx + 1} / {caseFrames.length} 步</Chip>
          <Chip tone="info" className="tnum">第 {frame.line} 行</Chip> <Chip>{frame.event === 'return' ? '返回' : '执行'}</Chip>
          {breakpointLine !== undefined && <Chip tone="amber" className="tnum">断点 第 {breakpointLine} 行</Chip>}
        </div>
      </div>
      {subtitle && <p className="wbv2-code-muted">{subtitle}</p>}
      {caseIds.length > 1 && (
        <div className="wbv2-code-meta" role="group" aria-label="公开样例选择">
          <span className="wbv2-code-stat">公开样例：</span>
          {caseIds.map(cid => <Chip key={cid} selected={cid === activeCase} onClick={() => { setSelectedCase(cid); setStep(0); }}>{cid}</Chip>)}
        </div>
      )}
      <div className="wbv2-trace-controls" role="toolbar" aria-label="步进控制">
        <Button variant="tonal" size="sm" disabled={idx === 0} onClick={() => setStep(s => Math.max(0, s - 1))}>上一步</Button>
        <input type="range" className="wbv2-trace-slider" min={0} max={Math.max(0, caseFrames.length - 1)} value={idx}
          aria-label="逐行变量步进滑块" onChange={e => setStep(Number(e.currentTarget.value))} />
        <Button variant="tonal" size="sm" disabled={idx >= caseFrames.length - 1} onClick={() => setStep(s => Math.min(caseFrames.length - 1, s + 1))}>下一步</Button>
        <Button variant="tonal" size="sm" onClick={jumpToException}>跳到异常行</Button>
        {anchor && idx === caseFrames.findIndex(f => f.line === breakpointLine) && (
          <ProcessTraceAnchorPill trace={{ ...anchor, kind: 'code_trace_frame', index: idx, caseId: frame.caseId, line: frame.line }} />
        )}
        {onAskCompanion && <Button variant="text" size="sm" onClick={() => onAskCompanion(frame)}>带着这一行问同伴</Button>}
      </div>
      {sourceLines.length > 0 && (
        <ol className="wbv2-trace-code" start={winStart + 1} aria-label="当前执行代码行">
          {sourceLines.slice(winStart, winEnd).map((lineText, offset) => {
            const lineNo = winStart + offset + 1;
            const active = lineNo === frame.line;
            return (
              <li key={lineNo} className={active ? 'wbv2-trace-line is-active' : 'wbv2-trace-line'} aria-current={active ? 'step' : undefined}>
                <span className="wbv2-trace-lno tnum">{lineNo}</span><code>{lineText || ' '}</code>
              </li>
            );
          })}
        </ol>
      )}
      {entries.length > 0 ? (
        <table className="wbv2-trace-vars" aria-label="当前行局部变量">
          <thead><tr><th>局部变量</th><th>当前值</th></tr></thead>
          <tbody>
            {entries.map(([name, val]) => {
              const formatted = formatTraceVal(val);
              const changed = prevFrame !== undefined && (!Object.hasOwn(prevFrame.variables, name) || formatTraceVal(prevFrame.variables[name]) !== formatted);
              return (
                <tr key={name} className={changed ? 'is-changed' : undefined}>
                  <td><code>{name}</code></td>
                  <td><code>{formatted}</code>{changed && <span className="wbv2-trace-delta">变更</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : <p className="wbv2-code-muted">当前行暂无局部变量。</p>}
    </section>
  );
}
function adjustIndent(value: string, start: number, end: number, dir: 'indent' | 'outdent') {
  if (dir === 'indent' && start === end) return { nextValue: value.slice(0, start) + '  ' + value.slice(end), nextStart: start + 2, nextEnd: start + 2 };
  const lineStart = value.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const lineEndIndex = value.indexOf('\n', end); const lineEnd = lineEndIndex === -1 ? value.length : lineEndIndex;
  let firstDelta = 0; let totalDelta = 0;
  const lines = value.slice(lineStart, lineEnd).split('\n').map((line, idx) => {
    const delta = dir === 'indent' ? 2 : line.startsWith('  ') ? -2 : line.startsWith(' ') || line.startsWith('\t') ? -1 : 0;
    if (idx === 0) firstDelta = delta; totalDelta += delta;
    return delta > 0 ? '  ' + line : line.slice(-delta);
  });
  const nextStart = Math.max(lineStart, start + firstDelta);
  const nextValue = value.slice(0, lineStart) + lines.join('\n') + value.slice(lineEnd);
  return { nextValue, nextStart, nextEnd: Math.max(nextStart, end + totalDelta) };
}
function CaseOutcomesZone({ result, heading, subtitle, traceSource, anchor }: {
  readonly anchor?: CodeTraceSource | undefined;
  readonly result: NonNullable<ReturnType<typeof normalizeCodeSandboxResult>>;
  readonly heading: string; readonly subtitle?: string | undefined; readonly traceSource?: string | undefined;
}) {
  const passTone = result.totalCount > 0 && result.passedCount === result.totalCount && result.verifiedIsolatedExecutor ? 'sage' : 'info';
  const extraChips = [
    result.totalDurationMs !== undefined && `总耗时 ${result.totalDurationMs} ms`, result.peakMemoryMb !== undefined && `峰值内存 ${result.peakMemoryMb} MB`,
  ].filter((x): x is string => Boolean(x));
  const isUnknown = result.verdict === 'unknown';
  const minimalCaseId = isUnknown ? null : selectMinimalFailingCaseId(result);
  const replayFrames = isUnknown ? [] : minimalCaseId ? result.traceFrames.filter(f => f.caseId === minimalCaseId) : result.traceFrames;
  const askCompanion = (frame?: CodeTraceFrameWire) => openDeskLens('companion', buildBreakpointCompanionPayload({
    sourceCode: traceSource, line: result.breakpointLine ?? frame?.line, caseId: minimalCaseId ?? undefined, variables: frame?.variables, reason: result.abstainReason,
  }));
  const askButton = (result.verdict === 'unknown' || result.breakpointLine !== undefined) && (
    <Button variant="text" size="sm" onClick={() => askCompanion(undefined)}>带着这一行问同伴</Button>
  );
  return (
    <>
      <section className="wbv2-code-zone" aria-label={heading}>
        <div className="wbv2-code-head">
          <h4>{heading}</h4>
          <Chip tone={result.verifiedIsolatedExecutor ? 'sage' : 'danger'}>{result.verifiedIsolatedExecutor ? '独立运行环境已验证' : '暂未验证独立运行环境'}</Chip>
        </div>
        {subtitle && <p className="wbv2-code-muted">{subtitle}</p>}
        <div className="wbv2-code-meta">
          <Chip tone={passTone}>测试通过 {result.passedCount} / {result.totalCount}（不折算总分）</Chip>
          <Chip tone="info">{result.verdict === 'unknown' ? '暂时无法评分' : PROJECTION_STATE_LABELS[result.state]}</Chip>
          {extraChips.map(text => <Chip key={text}>{text}</Chip>)}
        </div>
        {result.verdict === 'unknown' && (
          <p className="wbv2-code-missing" role="status">
            {result.abstainReason ? assessmentNote(result.abstainReason) : '还不能判断对错，不影响掌握度。'}
            {result.breakpointLine !== undefined ? ` 断点在第 ${result.breakpointLine} 行。` : ''}</p>
        )}
        {askButton}
        {result.compileError && (
          <div className="wbv2-code-error-box" role="status"><span className="wbv2-feedback-label">语法错误（不计 0 分）</span>
            <pre className="wbv2-code-stderr">{result.compileError}</pre></div>
        )}
        {result.missingCaseIds.length > 0 && (
          <p className="wbv2-code-missing" role="status">以下测试用例尚未返回结果：{result.missingCaseIds.join('、')}</p>
        )}
        {!isUnknown && (result.caseOutcomes.length > 0 ? (
          <ul className="wbv2-code-list">
            {result.caseOutcomes.map(item => (
              <li key={item.caseId} className="wbv2-code-item">
                <div className="wbv2-code-head">
                  <span className="wbv2-code-meta">{item.hidden ? <Chip>隐藏用例 · {item.passed ? '通过' : '未通过'}</Chip> : <code>{item.caseId}</code>}
                    {item.weight !== 1 && <Chip>权重 {item.weight}</Chip>}</span>
                  <span className="wbv2-code-meta">{item.durationMs !== undefined && <span className="wbv2-code-stat">{item.durationMs} ms</span>}
                    <Chip tone={item.passed ? 'sage' : 'info'}>{item.passed ? '测试通过' : CASE_STATUS_LABELS[item.status]}</Chip></span>
                </div>
                {!item.hidden && item.diagnostic && <p className="wbv2-code-muted">{item.diagnostic}</p>}
                {!item.hidden && item.stderr && <pre className="wbv2-code-stderr">{item.stderr}</pre>}
              </li>
            ))}
          </ul>
        ) : <p className="wbv2-code-muted">还没有各项测试的结果。</p>)}
      </section>
      {replayFrames.length > 0 ? (
        <PythonTraceStepper frames={replayFrames} sourceCode={traceSource} breakpointLine={result.breakpointLine}
          anchor={result.verifiedIsolatedExecutor && result.verdict === 'failed' && minimalCaseId
            && minimalCaseId === result.minimalFailingCaseId ? anchor : undefined}
          heading={minimalCaseId ? '逐步查看未通过的样例' : '逐行变量轨迹'} onAskCompanion={askCompanion}
          subtitle={minimalCaseId ? `样例 ${minimalCaseId} 没有通过。可以逐行查看运行时的变量变化。` : undefined} />
      ) : minimalCaseId ? (
        <section className="wbv2-code-zone" aria-label="逐步查看未通过的样例">
          <div className="wbv2-code-head"><h4>逐步查看未通过的样例</h4><Chip tone="info">{minimalCaseId}</Chip></div>
          <p className="wbv2-code-muted">这个样例没有逐行记录。看看上面的错误提示，或问问同伴。</p>
          {askButton}
        </section>
      ) : null}
    </>
  );
}
export function CodeSandboxCard({
  spec, rawAnswer, submittedRawAnswer, onRawAnswerChange, submitted, disabled, sandboxResult, anchor, onRunPublicSample,
}: {
  readonly spec: CodeQuestionSpec; readonly rawAnswer: string; readonly submittedRawAnswer?: string | null | undefined;
  readonly onRawAnswerChange: (encoded: string) => void; readonly submitted: boolean; readonly disabled?: boolean | undefined;
  readonly anchor?: CodeTraceSource | undefined;
  readonly sandboxResult?: CodeSandboxResultWire | unknown;
  readonly onRunPublicSample?: ((encodedAnswer: string) => Promise<CodePublicSampleResult>) | undefined;
}) {
  const editorId = useId(); const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [tabIndentEnabled, setTabIndentEnabled] = useState(true);
  const [sampleState, setSampleState] = useState<{ busy: boolean; notice: string; error: string; raw: CodeSandboxResultWire | null }>(
    { busy: false, notice: '', error: '', raw: null });
  const code = decodeCodeBankAnswer(rawAnswer, spec.slotId, spec.path) ?? '';
  const submittedCode = (submittedRawAnswer != null ? decodeCodeBankAnswer(submittedRawAnswer, spec.slotId, spec.path) : null) || code;
  const result = normalizeCodeSandboxResult(sandboxResult); const sampleResult = normalizeCodeSandboxResult(sampleState.raw);
  const lineCount = (submitted ? submittedCode : code).split('\n').length;
  const hasInput = spec.template ? rawAnswer.trim().length > 0 : code.trim().length > 0;
  const commitCode = (next: string) => onRawAnswerChange(
    spec.plainTextWire ? next : replaceBankAnswerRow(rawAnswer, spec.slotId, spec.path, next.trim() ? { kind: 'text', value: next } : null),
  );
  async function runSample() {
    if (!onRunPublicSample || sampleState.busy || disabled || submitted || !hasInput) return;
    setSampleState(p => ({ ...p, busy: true, error: '', notice: '' }));
    try {
      const res = await onRunPublicSample(rawAnswer);
      const notice = res.message || (!res.available ? '暂时无法运行代码，稍后再试跑样例吧。' : '');
      setSampleState({ busy: false, error: '', notice, raw: res.sandboxResult ?? null });
    } catch (caught) { setSampleState(p => ({ ...p, busy: false, error: formatLearnerError(caught, '公开样例试跑未完成，请稍后重试。') })); }
  }
  function applyIndent(dir: 'indent' | 'outdent') {
    const el = textareaRef.current; if (!el || disabled || submitted) return;
    const { nextValue, nextStart, nextEnd } = adjustIndent(code, el.selectionStart, el.selectionEnd, dir);
    commitCode(nextValue);
    requestAnimationFrame(() => { textareaRef.current?.focus(); textareaRef.current?.setSelectionRange(nextStart, nextEnd); });
  }
  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Escape') { event.currentTarget.blur(); return; }
    if (event.key === 'Tab' && tabIndentEnabled) { event.preventDefault(); applyIndent(event.shiftKey ? 'outdent' : 'indent'); }
  }
  const metaStats = [
    spec.template ? `${spec.template.slotIds.length} 处填空` : `${lineCount} 行`, spec.timeLimitMs !== undefined && `限时 ${spec.timeLimitMs} ms`,
    spec.memoryLimitMb !== undefined && `内存 ${spec.memoryLimitMb} MB`, spec.testCaseCount !== undefined && `${spec.testCaseCount} 个用例`,
  ].filter((item): item is string => Boolean(item));
  const traceSource = spec.template?.templateCode ?? (submitted ? submittedCode : code); const langLabel = LANGUAGE_LABELS[spec.language];
  return (
    <section className="wbv2-code-card" aria-label={`代码作答区（${langLabel}）`}>
      <header className="wbv2-code-head">
        <div className="wbv2-code-meta">
          <Chip tone="sage">{langLabel}</Chip>
          {metaStats.map(stat => <span key={stat} className="wbv2-code-stat">{stat}</span>)}
        </div>
        {!submitted && (
          <div className="wbv2-code-tools" role="toolbar" aria-label="代码编辑辅助操作">
            {onRunPublicSample && (
              <Button variant="filled" size="sm" loading={sampleState.busy} disabled={disabled || !hasInput}
                onClick={() => void runSample()}>{sampleState.busy ? '试跑中…' : '试跑样例'}</Button>
            )}
            {!spec.template && (
              <>
                {INDENT_BUTTONS.map(([dir, ariaLabel, label]) => (
                  <Button key={dir} variant="tonal" size="sm" disabled={disabled} aria-label={ariaLabel} onClick={() => applyIndent(dir)}>{label}</Button>
                ))}
                <Button variant={tabIndentEnabled ? 'tonal' : 'text'} size="sm" aria-pressed={tabIndentEnabled}
                  disabled={disabled} onClick={() => setTabIndentEnabled(p => !p)}>Tab 缩进：{tabIndentEnabled ? '开' : '关'}</Button>
                {spec.starterCode && (
                  <Button variant="text" size="sm" disabled={disabled || code === spec.starterCode} onClick={() => commitCode(spec.starterCode)}>恢复初始代码</Button>
                )}
              </>
            )}
          </div>
        )}
      </header>
      {spec.template ? (
        <CodeTemplateEditor template={spec.template} answer={submitted ? (submittedRawAnswer ?? '') : rawAnswer}
          disabled={disabled} {...(submitted ? {} : { onChange: onRawAnswerChange })} />
      ) : !submitted ? (
        <div className="wbv2-code-editor-wrap">
          <label htmlFor={editorId} className="visually-hidden">{langLabel} 代码编辑器</label>
          <PressureEditor ref={textareaRef} id={editorId} className="wbv2-code-textarea" projectKind="code"
            value={code} disabled={disabled}
            rows={Math.min(18, Math.max(8, lineCount + 1))} spellCheck={false} autoCapitalize="off" autoComplete="off" autoCorrect="off"
            placeholder={spec.starterCode || `在此编写 ${langLabel} 代码…`}
            onValue={commitCode} onKeyDown={handleKeyDown} />
          <p className="wbv2-code-muted">支持 <code>Tab</code> 缩进、<code>Shift+Tab</code> 反缩进与 <code>Esc</code> 退出焦点；触屏也可直接使用上方缩进按钮。</p>
        </div>
      ) : (
        <div className="wbv2-code-editor-wrap">
          <span className="wbv2-feedback-label">你的提交代码</span>
          {submittedCode.trim() ? <pre className="wbv2-code-pre"><code>{submittedCode}</code></pre> : <p className="wbv2-code-muted">本次未提交代码。</p>}
        </div>
      )}
      {!submitted && (sampleState.error || sampleState.notice || sampleResult) && (
        <div className="wbv2-code-editor-wrap">
          {sampleState.error && <p className="wbv2-error" role="alert">{sampleState.error}</p>}
          {sampleState.notice && !sampleResult && <p className="wbv2-code-muted" role="status">{sampleState.notice}</p>}
          {sampleResult && (
            <CaseOutcomesZone result={sampleResult} heading="公开样例试跑结果" traceSource={traceSource}
              subtitle="只试跑公开样例，不会交卷。交卷后会再运行隐藏测试。" />
          )}
        </div>
      )}
      {submitted && (!result ? (
        <div className="wbv2-code-zone" role="status">
          <strong>等待测试结果</strong>
          <p className="wbv2-code-muted">你的代码已保存。</p>
        </div>
      ) : (
        <div className="wbv2-code-editor-wrap">
          <CaseOutcomesZone result={result} anchor={anchor} heading="测试结果" traceSource={traceSource} />
          <section className="wbv2-code-zone wbv2-code-zone--qualitative" aria-label="代码风格建议">
            <div className="wbv2-code-head"><h4>代码风格建议</h4><Chip tone="amber">不打分</Chip></div>
            <p className="wbv2-code-muted">这些建议不影响测试结果，也不计入掌握度。</p>
            {result.qualitativeDimensions.length > 0 ? (
              <ul className="wbv2-code-list">
                {result.qualitativeDimensions.slice(0, 2).map(dim => (
                  <li key={dim.dimension} className="wbv2-code-item">
                    <div className="wbv2-code-head"><strong>{dim.dimension}</strong>
                      <span className="wbv2-code-meta"><Chip>同伴建议</Chip><Chip tone="amber">仅作参考</Chip></span></div>
                    <p className="wbv2-code-muted">{assessmentNote(dim.reason)}</p>
                  </li>
                ))}
              </ul>
            ) : <p className="wbv2-code-muted">还没有建议。你可以选中卡住的那一行，问问同伴。</p>}
          </section>
        </div>
      ))}
    </section>
  );
}
