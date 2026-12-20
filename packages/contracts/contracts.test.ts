import { describe, expect, it } from 'vitest';
import {
  buildDeterministicCompactionSummary, checkAndRecordDoomLoop, createDoomLoopState, validateJsonSchemaArgs,
} from './agent-harness.ts';
import { artifactLimits, artifactSchema, isRecord, MICRO_CANVAS_CSP } from './presentation.ts';
import {
  normalizeSkillResourcePath, parseSkillMarkdown, projectPlaybookToSkill, renderAvailableSkillsCatalog,
} from './skill-spec.ts';
import { createGuidedToolError, createToolError, formatToolErrorMessage, isToolError } from './tool-error.ts';
import {
  alignMemorizeEntryKind, classifyMemorizeDeck, isQaMemorizeCard, resolveMemorizeCardKind,
} from './index.ts';
import { isSourceFactId, sourceRefV1 } from './source-ref.ts';

describe('@mangekyo/contracts/presentation pure contract invariants', () => {
  it('provides pure type guard and JSON-serializable schema/limits/CSP constants', () => {
    expect([isRecord({ a: 1 }), isRecord(null), isRecord([]), isRecord('x'), artifactLimits.nodes,
      JSON.parse(JSON.stringify(artifactSchema))]).toEqual([true, false, false, false, 128, artifactSchema]);
    for (const d of ["default-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"])
      expect(MICRO_CANVAS_CSP).toContain(d);
  });
});

describe('@mangekyo/contracts/tool-error', () => {
  it('constructs, truncates, and validates unified ToolError and GuidedToolError shapes', () => {
    const err = createToolError('not_found', '未找到目标', {
      field: 'ref', candidates: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'],
      next: { tool: 'search_learning', args: { query: 'x' } },
    });
    const guided = createGuidedToolError('invalid_args', '参数错误', { tool: 'open_learning', args: { id: '1' } });
    expect([
      formatToolErrorMessage('   '), formatToolErrorMessage('abcdef', 3),
      isToolError(err), err.code, err.candidates?.length, isToolError(guided), guided.next.tool,
      ...[{ ok: true }, { ok: false, code: 'unknown_code', message: 'x' }, null].map(isToolError),
    ]).toEqual(['请求未能完成。', 'abc', true, 'not_found', 8, true, 'open_learning', false, false, false]);
  });
});

describe('@mangekyo/contracts/agent-harness', () => {
  it('validates JSON Schema tool arguments, tracks Doom-Loop state, and summarizes compaction checkpoints', () => {
    const schema = { type: 'object', required: ['id', 'count'], additionalProperties: false, properties: {
      id: { type: 'string', minLength: 2, maxLength: 10 }, count: { type: 'integer', minimum: 1, maximum: 5 },
      tags: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', enum: ['a', 'b'] } },
    } };
    expect(validateJsonSchemaArgs(schema, { id: 'ok', count: 3, tags: ['a'] })).toEqual({ ok: true });
    for (const bad of [{ id: 'x', count: 3 }, { id: 'ok', count: 1.5 }, { id: 'ok', count: 2, extra: true },
      { id: 'ok', count: 2, tags: ['z'] }]) expect(validateJsonSchemaArgs(schema, bad).ok).toBe(false);

    const loop = createDoomLoopState(), errorLoop = createDoomLoopState();
    for (let i = 0; i < 3; i++)
      expect(checkAndRecordDoomLoop(loop, i, 'open_learning', { id: 'same' }, 'pending').tripped).toBe(i === 2);
    for (let i = 0; i < 4; i++)
      expect(checkAndRecordDoomLoop(errorLoop, i, 'lookup', { id: `e${i}` }, 'error').tripped).toBe(i === 3);
    checkAndRecordDoomLoop(errorLoop, 1, 'lookup', { id: 'pending' }, 'pending');
    expect(errorLoop.consecutiveToolErrors).toBe(4);
    checkAndRecordDoomLoop(errorLoop, 4, 'lookup', { id: 'ok' }, 'ok');
    expect(errorLoop.consecutiveToolErrors).toBe(0);

    const summary = buildDeterministicCompactionSummary([
      { role: 'user', content: '帮我分析 01ARZ3NDEKTSV4RRFFQ69G5FAV 的错因' },
      { role: 'assistant', content: '正在调用工具查看。' },
      { role: 'tool', name: 'open_learning', content: '{"ok":false,"code":"not_found","message":"未找到"}' },
    ]);
    expect([summary.includes('01ARZ3NDEKTSV4RRFFQ69G5FAV'), summary.includes('open_learning')]).toEqual([true, true]);
  });
});

describe('@mangekyo/contracts/skill-spec', () => {
  it('parses SKILL.md frontmatter, validates resource paths, renders catalog, and projects Playbooks safely', () => {
    const parsed = parseSkillMarkdown(
      '---\nname: socratic-probe\ndescription: 引导学习者发现错因\nrole: primary\n'
      + 'allowed-tools: [open_learning, read_context]\nmetadata:\n  domain: math\n---\n# 教学步骤\n先追问前提条件。',
    );
    expect(parsed.frontmatter).toMatchObject({
      name: 'socratic-probe', allowedTools: ['open_learning', 'read_context'], metadata: { domain: 'math' },
    });
    expect(() => parseSkillMarkdown('no frontmatter')).toThrow();
    const catalog = renderAvailableSkillsCatalog(
      [{ name: 'socratic-probe', description: '引导追问', source: 'builtin', role: 'primary' }],
    );
    const projected = projectPlaybookToSkill({
      id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', name: '画图析题', goal: '避免漏看边界条件',
      strategySteps: ['标出已知量', '检查单位'], counterexamples: ['勿直接套公式'],
    });
    expect([
      normalizeSkillResourcePath('references/rubric.md'), normalizeSkillResourcePath('../secret.md'),
      normalizeSkillResourcePath('references/script.sh'), catalog.includes('<available_skills>'),
      catalog.includes('socratic-probe'), /^playbook-/.test(projected.frontmatter.name),
      projected.body.includes('标出已知量'),
    ]).toEqual(['references/rubric.md', null, null, true, true, true, true]);
  });
});

describe('@mangekyo/contracts/source-ref', () => {
  it('validates ULID fact IDs and canonical SourceRefV1 anchors', () => {
    const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const ref = { v: 1, fact: { id, rev: 2, type: 'content.textbookPage' },
      anchor: { kind: 'answer-slot', itemId: 'q1', slotId: 's1', path: ['a', 0] } };
    expect([
      isSourceFactId(id), isSourceFactId('not-a-ulid'), sourceRefV1(ref),
      sourceRefV1({ v: 2, fact: { id, rev: 1, type: 'x' }, anchor: { kind: 'whole' } }),
      sourceRefV1({ v: 1, fact: { id, rev: 0, type: 'x' }, anchor: { kind: 'whole' } }),
    ]).toEqual([true, false, ref, undefined, undefined]);
  });
});

describe('@mangekyo/contracts memorize kind consistency', () => {
  it('unifies entry-first kind resolution, QA mode, deck classification and switch alignment', () => {
    const vocabCard = { kind: 'vocab', origin: 'imported' } as const;
    const formulaCard = { kind: 'formula', origin: 'imported' } as const;
    const personalFact = { kind: 'fact', origin: 'personal' } as const;
    const personalPair = { kind: 'concept_pair', origin: 'personal' } as const;
    expect([
      resolveMemorizeCardKind(vocabCard, 'qa'), isQaMemorizeCard(vocabCard, 'qa'),
      classifyMemorizeDeck([vocabCard], 'qa'),
      resolveMemorizeCardKind(formulaCard, 'vocab'), isQaMemorizeCard(formulaCard, 'vocab'),
      classifyMemorizeDeck([formulaCard], 'vocab'),
      classifyMemorizeDeck([vocabCard, {}], 'qa'),
      isQaMemorizeCard(personalFact), classifyMemorizeDeck([personalFact]),
      isQaMemorizeCard(personalPair), classifyMemorizeDeck([personalPair]),
      alignMemorizeEntryKind('vocab', 'qa'), alignMemorizeEntryKind('formula', 'qa'),
      alignMemorizeEntryKind('formula', 'vocab'), alignMemorizeEntryKind('concept_pair', 'vocab'),
      alignMemorizeEntryKind('formula', 'mixed'),
    ]).toEqual([
      'vocab', false, 'vocab', 'formula', true, 'qa', 'mixed', true, 'qa', false, 'vocab',
      'fact', 'formula', 'vocab', 'concept_pair', 'formula',
    ]);
  });
});
