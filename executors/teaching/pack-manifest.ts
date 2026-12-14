import { parseDocument, visit, isAlias, isNode, isMap, isScalar } from 'yaml';
import { z } from 'zod';
import { isIP } from 'node:net';
import { assertSafeEndpointUrl, isRestrictedHost, normalizeHost } from '@mangekyo/executor-connectors';
import { approvedPackImage } from '@mangekyo/executor-code-sandbox';
import { isSpoilerMarkup } from '@mangekyo/kernel';
import { forbiddenMkxAssessmentText, validateMkxAssessmentBindings, validateMkxSource } from '@mangekyo/presentation-runtime/mkx';

export function declaration(source: string) {
  if (Buffer.byteLength(source) > 131072) throw Error('Oversize pack');
  const doc = parseDocument(source, { schema: 'core', uniqueKeys: true, resolveKnownTags: false });
  if (doc.errors.length || doc.warnings.length || doc.directives.yaml.version !== '1.2') throw Error('Invalid pack YAML');
  visit(doc, (_, node, path) => {
    if (path.length > 24 || isAlias(node) || (isNode(node) && (node.tag || node.anchor)))
      throw Error('Unsupported YAML node');
    if (isMap(node) && node.items.some(({ key }) => !isScalar(key) || typeof key.value !== 'string' ||
      ['__proto__', 'constructor', 'prototype', '<<'].includes(key.value))) throw Error('Invalid YAML key');
    if (isScalar(node) && typeof node.value === 'string') guardText(node.value);
  });
  return doc.toJS({ maxAliasCount: 0 }) as unknown;
}

export function guardText(value: string) {
  const text = value.normalize('NFKC');
  if (/\.\.|\\|[\u0000-\u0008\u000b\u000c\u000e-\u001f]|\.(?:[cm]?[jt]sx?)\b/i.test(text) ||
      /javascript\s*:|data\s*:text\/|dangerouslySetInnerHTML|<\s*(?:script|iframe|style|link|img)\b/i.test(text) ||
      /(?:RegExp|regex)\s*[(=:]|(?:eval|Function|import)\s*\(/i.test(text) ||
      [...text.matchAll(/(?<!<)\/([^/\n]+)(?=\/)/gu)].some(match => /\p{Script=Han}/u.test(match[1]!)))
    throw Error('Unsafe pack text');
}

const id = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/);
const token = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const plain = z.string().trim().min(1).max(1000).refine(s => !/[<>]|\/\/|https?:|!\[/i.test(s));
const list = <T extends z.ZodType>(item: T) => z.array(item).max(16).default([]);
const hook = z.strictObject({
  id, event: z.enum(['attempt.submitted', 'interactive_check.stuck', 'source.ingested', 'exam.taper_entered',
    'cognition.forgetting_threshold', 'learner.reentry_after_gap']),
  cooldownHours: z.int().min(1).max(8760), minCount: z.int().positive().default(1),
  quietDuringCarePause: z.literal(true).default(true), quietDuringExamTaper: z.literal(true).default(true),
  action: z.union([
    z.strictObject({ kind: z.literal('schedule_agent_job'), recipe: id }),
    z.strictObject({ kind: z.literal('proposal'), level: z.literal(2), topic: z.literal('review'), recipe: id }),
    z.strictObject({ kind: z.literal('read_projection'), projection: z.literal('exam') }),
  ]),
}).refine(row => (row.event === 'exam.taper_entered') === (row.action.kind === 'read_projection'));

const preset = z.union([
  z.strictObject({ id, mode: z.enum(['presentation', 'prompt']), source: z.string().min(1), fallback: plain }),
  z.strictObject({ id, mode: z.literal('sim'), periodSeconds: z.number().min(0.5).max(60), fallback: plain }),
]);
type Preset = z.infer<typeof preset>;

// The only Sim body is platform-owned. A pack supplies a bounded period, never script text.
export function expandPreset(input: Preset) {
  const p = preset.parse(input);
  const sim = p.mode === 'sim';
  if (!sim && (/<\s*Sim\b|\/\/|https?:|!\[|(?:^|\s)style\s*=/i.test(p.source))) throw Error('Unsafe pack markup');
  const source = sim ? '<Sim width="320" height="160" controls>' +
    'function onReset(s){s.t=0} function onStep(dt,s){s.t+=dt}' +
    'function onDraw(c,s,sim,theme){c.fillStyle=theme.primary;' +
    'c.fillRect(152+128*Math.sin(s.t*2*Math.PI/' + p.periodSeconds + '),72,16,16)}</Sim>' : p.source;
  guardText(source);
  guardText(p.fallback);
  if (forbiddenMkxAssessmentText(p.fallback) || (!sim && forbiddenMkxAssessmentText(source)) ||
      (p.mode === 'prompt' && Buffer.byteLength(source) > 8192)) throw Error('Invalid pack content');
  const result = validateMkxSource(source, { mode: p.mode === 'prompt' ? 'prompt' : 'presentation' });
  if (!result.ok || !result.doc.complete || isSpoilerMarkup(source) || isSpoilerMarkup(p.fallback))
    throw Error('Invalid or revealing pack preset');
  return source;
}

export const manifest = z.strictObject({
  apiVersion: z.literal('mangekyo.pack/v1'), id, version: z.string().regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/),
  disciplines: z.array(z.string().regex(/^[\p{L}\p{N}_-]{1,64}$/u)).min(1).max(32),
  skills: list(z.strictObject({
    id, scope: z.enum(['companion', 'background']), liftId: token,
    references: list(z.string().regex(/^[a-z0-9-]{1,64}\.md$/)),
  })),
  rubrics: list(z.strictObject({
    id, calculatorAllowed: z.literal(false).optional(), significantFiguresStrict: z.literal(true).optional(),
    checks: list(plain.regex(/^@(?:check|unknown) .+/)),
  }).refine(r => r.calculatorAllowed === false || r.significantFiguresStrict || r.checks.length)),
  mkxPresets: list(preset),
  fastPassPresets: list(z.union([
    z.strictObject({
      id, evaluator: z.literal('numeric-equivalence@1'), tolerance: z.number().min(0).max(1),
      significantFigures: z.int().min(1).max(512).optional(), unit: plain.optional(),
    }),
    z.strictObject({
      id, prompt: id, slotId: token, expected: z.union([
        z.strictObject({ kind: z.literal('text'), value: plain }),
        z.strictObject({ kind: z.literal('numeric'), value: z.number(), unit: plain.nullable() }),
      ]),
    }),
  ])),
  sandboxRuntimes: list(z.strictObject({ language: z.enum(['python', 'javascript', 'typescript']), image: z.string() })),
  eventHooks: list(hook),
  ingestConnectors: list(z.strictObject({
    id, label: plain, readOnly: z.literal(true), url: z.string().regex(/^https:\/\/[a-z0-9.-]+(?:\/[a-zA-Z0-9._/-]*)?$/),
  })),
  mcpTools: list(z.strictObject({ serverId: token, name: token, readOnly: z.literal(true) })),
  backgroundRecipes: list(z.strictObject({ id, skill: id, maxTokens: z.int().min(256).max(4096) })),
});
export type Pack = z.infer<typeof manifest>;

export function parsePack(source: string, env: NodeJS.ProcessEnv = process.env) {
  const pack = manifest.parse(declaration(source));
  for (const { image } of pack.sandboxRuntimes) approvedPackImage(image, env);
  for (const { url } of pack.ingestConnectors) {
    const host = normalizeHost(assertSafeEndpointUrl(url, { allowLoopbackHttp: false }).hostname);
    if (!host.includes('.') || isRestrictedHost(host) || isIP(host)) throw Error('Unsafe pack endpoint');
  }
  for (const p of pack.mkxPresets) expandPreset(p);
  for (const fp of pack.fastPassPresets) {
    if (!('prompt' in fp)) continue;
    const prompt = pack.mkxPresets.find(p => p.mode === 'prompt' && p.id === fp.prompt);
    if (!prompt) throw Error('Unknown prompt');
    const slots = [{ slotId: fp.slotId, fields: [{ path: '', kind: fp.expected.kind }] }];
    const result = validateMkxSource(expandPreset(prompt), { mode: 'prompt', declaredSlots: slots });
    if (!result.ok || !validateMkxAssessmentBindings(result.doc, slots).ok) throw Error('Invalid Fast-Pass slot');
  }
  for (const r of pack.backgroundRecipes)
    if (!pack.skills.some(s => s.id === r.skill && s.scope === 'background')) throw Error('Unknown background skill');
  for (const { action } of pack.eventHooks)
    if ('recipe' in action && !pack.backgroundRecipes.some(r => r.id === action.recipe)) throw Error('Unknown recipe');
  return pack;
}
