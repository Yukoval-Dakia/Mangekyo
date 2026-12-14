import { describe, expect, it } from 'vitest';
import {
  buildDeterministicCompactionSummary,
  checkAndRecordDoomLoop,
  createDoomLoopState,
  validateJsonSchemaArgs,
} from './agent-harness.ts';
import { answerControlView } from './answer-control.ts';
import {
  artifactLimits,
  artifactSchema,
  isRecord,
  MICRO_CANVAS_CSP,
  MKX_VERSION,
  type MkxDocument,
} from './presentation.ts';
import {
  normalizeSkillResourcePath,
  parseSkillMarkdown,
  projectPlaybookToSkill,
  renderAvailableSkillsCatalog,
} from './skill-spec.ts';
import {
  createGuidedToolError,
  createToolError,
  formatToolErrorMessage,
  isToolError,
} from './tool-error.ts';
import { isSourceFactId, sourceRefV1 } from './source-ref.ts';

describe('@mangekyo/contracts/presentation pure contract invariants', () => {
  it('pins the mkx document wire version independently of legacy artifacts', () => {
    const doc: MkxDocument = { protocol: 'mkx', version: MKX_VERSION, complete: true, errors: [], children: [] };
    expect(JSON.parse(JSON.stringify(doc))).toMatchObject({ protocol: 'mkx', version: 1 });
  });

  it('provides pure type guard and JSON-serializable schema/limits/CSP constants', () => {
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(isRecord('x')).toBe(false);

    expect(JSON.parse(JSON.stringify(artifactSchema))).toEqual(artifactSchema);
    expect(artifactLimits.nodes).toBe(128);
    expect(MICRO_CANVAS_CSP).toContain("default-src 'none'");
    expect(MICRO_CANVAS_CSP).toContain("frame-ancestors 'none'");
    expect(MICRO_CANVAS_CSP).toContain("base-uri 'none'");
    expect(MICRO_CANVAS_CSP).toContain("form-action 'none'");
  });
});

describe('@mangekyo/contracts/tool-error', () => {
  it('constructs, truncates, and validates unified ToolError and GuidedToolError shapes', () => {
    expect(formatToolErrorMessage('   ')).toBe('请求未能完成。');
    expect(formatToolErrorMessage('abcdef', 3)).toBe('abc');

    const err = createToolError('not_found', '未找到目标', {
      field: 'ref',
      candidates: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'],
      next: { tool: 'search_learning', args: { query: 'x' } },
    });
    expect(isToolError(err)).toBe(true);
    expect(err.code).toBe('not_found');
    expect(err.candidates?.length).toBe(8);

    const guided = createGuidedToolError('invalid_args', '参数错误', { tool: 'open_learning', args: { id: '1' } });
    expect(isToolError(guided)).toBe(true);
    expect(guided.next.tool).toBe('open_learning');

    expect(isToolError({ ok: true })).toBe(false);
    expect(isToolError({ ok: false, code: 'unknown_code', message: 'x' })).toBe(false);
    expect(isToolError(null)).toBe(false);
  });
});

describe('@mangekyo/contracts/answer-control', () => {
  it('builds a blank public v1 Artifact from note, selection, and listen controls', () => {
    const view = answerControlView({
      controls: [
        { kind: 'note', id: 'ans-1', label: '写出步骤' },
        {
          kind: 'selection',
          id: 'beats-1',
          label: '节拍',
          layout: 'beats',
          tail: '',
          items: [{ id: 'b1', label: '1' }, { id: 'b2', label: '2' }],
        },
        { kind: 'listen', lanes: ['beats-1'], bpm: 100 },
      ],
    });
    expect(view?.version).toBe(1);
    expect(view?.sections[0]?.nodes.map(n => n.kind)).toEqual(['note', 'selection', 'listen', 'action']);

    expect(answerControlView(null)).toBeUndefined();
    expect(answerControlView({ controls: [] })).toBeUndefined();
    expect(answerControlView({ controls: [{ kind: 'bad', id: 'x', label: 'y' }] })).toBeUndefined();
  });
});

describe('@mangekyo/contracts/agent-harness', () => {
  it('validates JSON Schema tool arguments, tracks Doom-Loop state, and summarizes compaction checkpoints', () => {
    const schema = {
      type: 'object',
      required: ['id', 'count'],
      additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 2, maxLength: 10 },
        count: { type: 'integer', minimum: 1, maximum: 5 },
        tags: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', enum: ['a', 'b'] } },
      },
    };
    expect(validateJsonSchemaArgs(schema, { id: 'ok', count: 3, tags: ['a'] })).toEqual({ ok: true });
    expect(validateJsonSchemaArgs(schema, { id: 'x', count: 3 }).ok).toBe(false);
    expect(validateJsonSchemaArgs(schema, { id: 'ok', count: 1.5 }).ok).toBe(false);
    expect(validateJsonSchemaArgs(schema, { id: 'ok', count: 2, extra: true }).ok).toBe(false);
    expect(validateJsonSchemaArgs(schema, { id: 'ok', count: 2, tags: ['z'] }).ok).toBe(false);

    const loop = createDoomLoopState();
    for (let i = 0; i < 3; i++) {
      const step = checkAndRecordDoomLoop(loop, i, 'open_learning', { id: 'same' }, 'pending');
      if (i < 2) expect(step.tripped).toBe(false);
      else expect(step.tripped).toBe(true);
    }

    const errorLoop = createDoomLoopState();
    for (let i = 0; i < 4; i++) {
      const step = checkAndRecordDoomLoop(errorLoop, i, 'lookup', { id: `e${i}` }, 'error');
      expect(step.tripped).toBe(i === 3);
    }
    checkAndRecordDoomLoop(errorLoop, 1, 'lookup', { id: 'pending' }, 'pending');
    expect(errorLoop.consecutiveToolErrors).toBe(4);
    checkAndRecordDoomLoop(errorLoop, 4, 'lookup', { id: 'ok' }, 'ok');
    expect(errorLoop.consecutiveToolErrors).toBe(0);

    const summary = buildDeterministicCompactionSummary([
      { role: 'user', content: '帮我分析 01ARZ3NDEKTSV4RRFFQ69G5FAV 的错因' },
      { role: 'assistant', content: '正在调用工具查看。' },
      { role: 'tool', name: 'open_learning', content: '{"ok":false,"code":"not_found","message":"未找到"}' },
    ]);
    expect(summary).toContain('01ARZ3NDEKTSV4RRFFQ69G5FAV');
    expect(summary).toContain('open_learning');
  });
});

describe('@mangekyo/contracts/skill-spec', () => {
  it('parses SKILL.md frontmatter, validates resource paths, renders catalog, and projects Playbooks safely', () => {
    const parsed = parseSkillMarkdown([
      '---',
      'name: socratic-probe',
      'description: 引导学习者发现错因',
      'role: primary',
      'allowed-tools: [open_learning, read_context]',
      'metadata:',
      '  domain: math',
      '---',
      '# 教学步骤',
      '先追问前提条件。',
    ].join('\n'));
    expect(parsed.frontmatter.name).toBe('socratic-probe');
    expect(parsed.frontmatter.allowedTools).toEqual(['open_learning', 'read_context']);
    expect(parsed.frontmatter.metadata?.domain).toBe('math');
    expect(() => parseSkillMarkdown('no frontmatter')).toThrow();

    expect(normalizeSkillResourcePath('references/rubric.md')).toBe('references/rubric.md');
    expect(normalizeSkillResourcePath('../secret.md')).toBeNull();
    expect(normalizeSkillResourcePath('references/script.sh')).toBeNull();

    const catalog = renderAvailableSkillsCatalog([
      { name: 'socratic-probe', description: '引导追问', source: 'builtin', role: 'primary' },
    ]);
    expect(catalog).toContain('<available_skills>');
    expect(catalog).toContain('socratic-probe');

    const projected = projectPlaybookToSkill({
      id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      name: '画图析题',
      goal: '避免漏看边界条件',
      strategySteps: ['标出已知量', '检查单位'],
      counterexamples: ['勿直接套公式'],
    });
    expect(projected.frontmatter.name).toMatch(/^playbook-/);
    expect(projected.body).toContain('标出已知量');
  });
});

describe('@mangekyo/contracts/source-ref', () => {
  it('validates ULID fact IDs and canonical SourceRefV1 anchors', () => {
    const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    expect(isSourceFactId(id)).toBe(true);
    expect(isSourceFactId('not-a-ulid')).toBe(false);

    const valid = sourceRefV1({
      v: 1,
      fact: { id, rev: 2, type: 'content.textbookPage' },
      anchor: { kind: 'answer-slot', itemId: 'q1', slotId: 's1', path: ['a', 0] },
    });
    expect(valid).toEqual({
      v: 1,
      fact: { id, rev: 2, type: 'content.textbookPage' },
      anchor: { kind: 'answer-slot', itemId: 'q1', slotId: 's1', path: ['a', 0] },
    });
    expect(sourceRefV1({ v: 2, fact: { id, rev: 1, type: 'x' }, anchor: { kind: 'whole' } })).toBeUndefined();
    expect(sourceRefV1({ v: 1, fact: { id, rev: 0, type: 'x' }, anchor: { kind: 'whole' } })).toBeUndefined();
  });
});
