import { expect, it } from 'vitest';

import { materialSections, providerDisplayName } from './companion.tsx';
import { normalizeKnowledgeGraphResponse } from './knowledge-graph/normalize';
import type { Route } from './model-route';
import type { Settings } from './api';

const settings = {
  providers: [{ id: 'cloud', label: '课堂云助手', baseUrl: 'https://api.openai.example/v1', model: 'm', protocol: 'openai', reasoningEffort: 'low', hasKey: true }],
} as unknown as Settings;

const route = {
  providerId: 'cloud', model: 'm', protocol: 'openai', baseUrl: 'https://api.openai.example/v1', reasoningEffort: 'low',
} as const satisfies Route;

it('keeps astral characters intact at UTF-16 excerpt boundaries', () => {
  const text = 'a'.repeat(2999) + '🙂' + 'b'.repeat(3000);
  const sections = materialSections(text);
  expect(sections.every(section => !/\p{Surrogate}/u.test(section.text))).toBe(true);
  expect(sections.flatMap(section => [...section.text]).length).toBe([...text].length);
});

it('names the receiving service without exposing the model slug', () => {
  expect(providerDisplayName(settings, route)).toBe('课堂云助手');
  expect(providerDisplayName(undefined, { ...route, baseUrl: 'http://127.0.0.1:11434/v1' })).toBe('本机模型');
  expect(providerDisplayName(undefined, { ...route, baseUrl: 'https://api.openai.example/v1' })).toBe('api');
  expect(providerDisplayName(undefined, undefined)).toBeNull();
});

it('keeps internal graph and question proposals out of learner review', () => {
  const pendingProposals = ['createKnowledgeEdge', 'proposeQuestionMeta', 'mergeKnowledgeEntity']
    .map(command => ({ proposalId: command, commandType: `content.${command}` }));
  expect(normalizeKnowledgeGraphResponse({ pendingProposals }).pendingProposals.map(item => item.id)).toEqual(['mergeKnowledgeEntity']);
});
