import { describe, expect, it } from 'vitest';
import {
  checkAndRecordDoomLoop,
  createDoomLoopState,
  validateJsonSchemaArgs,
} from './agent-harness.ts';
import {
  normalizeSkillResourcePath,
  parseSkillMarkdown,
  projectPlaybookToSkill,
} from './skill-spec.ts';
import { createToolError, formatToolErrorMessage, isToolError } from './tool-error.ts';
import { isSourceFactId, sourceRefV1 } from './source-ref.ts';

describe('@mangekyo/contracts/tool-error', () => {
  it('bounds candidates and rejects malformed tool errors', () => {
    expect(formatToolErrorMessage('abcdef', 3)).toBe('abc');

    const err = createToolError('not_found', '未找到目标', {
      field: 'ref',
      candidates: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'],
      next: { tool: 'search_learning', args: { query: 'x' } },
    });
    expect(err.candidates?.length).toBe(8);
    expect(isToolError({ ok: true })).toBe(false);
    expect(isToolError({ ok: false, code: 'unknown_code', message: 'x' })).toBe(false);
    expect(isToolError(null)).toBe(false);
  });
});

describe('@mangekyo/contracts/agent-harness', () => {
  it('validates JSON Schema tool arguments, and tracks Doom-Loop state', () => {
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
  });
});

describe('@mangekyo/contracts/skill-spec', () => {
  it('parses SKILL.md frontmatter, validates resource paths, and projects Playbooks safely', () => {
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
    expect(isSourceFactId('not-a-ulid')).toBe(false);

    const valid = {
      v: 1,
      fact: { id, rev: 2, type: 'content.textbookPage' },
      anchor: { kind: 'answer-slot', itemId: 'q1', slotId: 's1', path: ['a', 0] },
    };
    expect(sourceRefV1(valid)).toEqual(valid);
    expect(sourceRefV1({ v: 2, fact: { id, rev: 1, type: 'x' }, anchor: { kind: 'whole' } })).toBeUndefined();
    expect(sourceRefV1({ v: 1, fact: { id, rev: 0, type: 'x' }, anchor: { kind: 'whole' } })).toBeUndefined();
  });
});
