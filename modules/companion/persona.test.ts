import { expect, it } from 'vitest';
import { companionPersonaSchema, DEFAULT_COMPANION_PERSONA, formatPersonaPrompt, MAX_PERSONA_CHARS, normalizeCompanionPersona } from './persona.ts';

it('normalizes defaults and formats persona prompt within 200 chars', () => {
  expect(normalizeCompanionPersona()).toEqual(DEFAULT_COMPANION_PERSONA);
  expect(companionPersonaSchema.parse({ addressAs: '  阿宇\n同学 ', tone: ' direct ', strictness: 'rigorous', hintPacing: 'socratic', note: ' 先给反例\t再总结 ' }))
    .toEqual({ addressAs: '阿宇 同学', tone: 'direct', strictness: 'rigorous', hintPacing: 'socratic', note: '先给反例 再总结' });
  const rendered = formatPersonaPrompt({ addressAs: '阿宇', tone: 'calm', strictness: 'gentle', hintPacing: 'direct', note: '少用术语' });
  expect(rendered).toContain('称呼「阿宇」；语气沉稳克制；严格度温和鼓励；提示节奏精炼直给；补充：少用术语');
  expect([...rendered].length).toBeLessThanOrEqual(MAX_PERSONA_CHARS);
});

it('rejects invalid enums, unknown keys, control chars, and >200 char prompts', () => {
  expect(() => companionPersonaSchema.parse(null)).toThrow();
  expect(() => companionPersonaSchema.parse({ extra: 1 })).toThrow();
  expect(() => companionPersonaSchema.parse({ tone: 'rude' })).toThrow();
  expect(() => companionPersonaSchema.parse({ addressAs: 'a'.repeat(25) })).toThrow();
  expect(() => companionPersonaSchema.parse({ note: 'bad\0text' })).toThrow();
  expect(() => companionPersonaSchema.parse({ note: '长'.repeat(160) })).toThrow();
});
