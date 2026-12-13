import { describe, expect, it } from 'vitest';
import { parseMkx, validateMkxAssessmentBindings, validateMkxSource, type MkxSlot } from './index.ts';

const modes = ['assessment', 'prompt'] as const;
const captures = [
  '<ChoiceGroup bindSlot="s" minSelect={1} maxSelect={1} layout="grid"><Choice value="A">甲</Choice></ChoiceGroup>',
  '<InputSlot bindSlot="s" inputKind="numeric" unit="m" placeholder="长度"/>',
  '<OrderList bindSlot="s"><OrderItem value="a">甲</OrderItem><OrderItem value="b">乙</OrderItem></OrderList>',
  '<MatchBoard bindSlot="s" mode="pair"><MatchItem id="a" side="left"/><MatchItem id="b" side="right"/></MatchBoard>',
  '<Stage><DrawLayer bindSlot="s" tools="vector,point" maxItems={2} snapGrid={10}/></Stage>',
  '<Slider bindSlot="s" bindPath=""/>',
  '<Toggle bindSlot="s"/>',
  '<Stage><Drag axis="x" bindSlot="s"/></Stage>',
  '<Sim bindSlot="s" captureKeys={["x","y"]}>function draw(ctx) {ctx.fillRect(0,0,1,1)}</Sim>',
];
const slot = (kind: MkxSlot['fields'][number]['kind'], path = '') => ({ slotId: 's', fields: [{ kind, path }] });

it('keeps capture syntax outside default and explicit presentation mode', () => {
  for (const source of [...captures, '<Slider bindPath="/x"/>']) {
    expect(validateMkxSource(source).ok, source).toBe(false);
    expect(validateMkxSource(source, { mode: 'presentation' }).ok, source).toBe(false);
  }
  expect(validateMkxSource('<PredictGate skippable/>').ok).toBe(true);
});

describe.each(modes)('%s mode', mode => {
  it('accepts the five capture families and existing controls with typed bindings', () => {
    const numeric = [1, 5, 7];
    captures.forEach((source, i) => {
      const declaredSlots = [slot(numeric.includes(i) ? 'numeric' : 'structured')];
      expect(validateMkxSource(source, { mode, declaredSlots }).ok, source).toBe(true);
    });
    for (const source of ['<Toggle bindSlot="s"/>', ...['text', 'expr', 'code'].map(k => `<InputSlot bindSlot="s" inputKind="${k}"/>`)]) {
      expect(validateMkxSource(source, { mode, declaredSlots: [slot('text')] }).ok).toBe(true);
    }
    const answerSlots = [{ slotId: 'answer', fields: [{ kind: 'text' as const, path: '' }, { kind: 'text' as const, path: '/answer' }] }];
    expect(validateMkxSource('<InputSlot inputKind="text" bindSlot="answer"/>', { mode, declaredSlots: answerSlots }).ok).toBe(true);
    expect(
      validateMkxSource('<InputSlot inputKind="text" bindSlot="answer" bindPath="/answer"/>', { mode, declaredSlots: answerSlots }).ok,
    ).toBe(true);
  });

  it('blocks secrets in attributes, text and raw Sim, unsafe actions and invalid capture declarations', () => {
    for (const key of ['expected', 'rubric', 'solution', 'answer', 'gradingKey', 'assessment_contract']) {
      for (const source of [
        `<Card ${key}="x"/>`, `<Card title="${key}"/>`, `<Card>${key}</Card>`, `<Sim>const ${key}=1</Sim>`,
      ]) {
        expect(validateMkxSource(source, { mode }).ok, source).toBe(false);
      }
    }
    expect(validateMkxSource('<Card title=\'bindSlot="answer"\'/>', { mode }).ok).toBe(false);
    for (const source of [
      '<PredictGate skippable/>', '<Submit/>', '<Form/>', '<Card action="/api"/>', '<Card>https://example.org</Card>',
      '<Card>答案：4</Card>', '<Card>eval(x)</Card>', '<Sim>fetch("/api")</Sim>', '<Card title="//example.org"/>',
      '<Choice value="x"/>', '<ChoiceGroup bindSlot="s"><OrderItem value="x"/></ChoiceGroup>',
      '<InputSlot inputKind="text"/>', '<InputSlot inputKind="file" bindSlot="s"/>', '<DrawLayer bindSlot="s"/>',
      '<Slider bindPath="/x"/>', '<Slider bindSlot="s" bindPath="x"/>', '<Slider bindSlot="s" bindPath="/~2"/>',
      '<Card bindSlot="s"/>', '<Sim bindSlot="s" captureKeys={[1]}/>', '<Slider bindSlot={x}/>',
    ]) expect(validateMkxSource(source, { mode }).ok, source).toBe(false);
  });
});

it('enforces byte ceilings, distinct prompt slots and a root boolean skippable flag', () => {
  for (const mode of modes) {
    const limit = mode === 'prompt' ? 8192 : 16384;
    const source = '<Card>图</Card>'.padEnd(limit - 2);
    expect(validateMkxSource(source, { mode }).ok).toBe(true);
    expect(validateMkxSource(source + ' ', { mode }).ok).toBe(false);
    expect(parseMkx(source + ' ', { mode }).errors).toHaveLength(1);
  }
  const prompt = (source: string) => validateMkxSource(source, { mode: 'prompt' });
  expect(prompt('<Stack/>')).toMatchObject({ ok: true, skippable: true });
  expect(prompt('<Stack skippable={false}/>')).toMatchObject({ ok: true, skippable: false });
  expect(prompt('<Stack skippable="no"/>').ok).toBe(false);
  expect(prompt('<Stack><Toggle skippable/></Stack>').ok).toBe(false);
  expect(validateMkxSource('<Stack skippable/>', { mode: 'assessment' }).ok).toBe(false);
  const toggles = (ids: string) => [...ids].map(id => `<Toggle bindSlot="${id}"/>`).join('');
  expect(prompt(toggles('abcd').replaceAll('Toggle', 'Slider')).ok).toBe(true);
  expect(prompt(toggles('abcda')).ok).toBe(true);
  expect(prompt(toggles('abcde')).ok).toBe(false);
  expect(validateMkxSource(toggles('abcde'), { mode: 'assessment' }).ok).toBe(true);
});

it('checks every address and kind across public blocks, including host inputs and criterion reachability', () => {
  const path = '/a~1b/~0';
  const a = parseMkx(`<InputSlot inputKind="text" bindSlot="s" bindPath="${path}"/>`);
  const b = parseMkx('<Slider bindSlot="t"/>');
  const slots = [slot('text', path), { ...slot('numeric'), slotId: 't' }];
  const inputs = [{ slotId: 's', path }, { slotId: 't', path: '' }];
  const lint = validateMkxAssessmentBindings;
  expect(lint([a, b], slots, [{ inputs }]).ok).toBe(true);
  expect(lint(a, [slot('numeric', path)])).toMatchObject({ ok: false, error: 'Incompatible binding kind' });
  expect(lint(parseMkx('<Card bindSlot="s"/>'), [slot('structured')]).ok).toBe(false);
  expect(lint(parseMkx('<Slider bindSlot="s">'), [slot('numeric')]).ok).toBe(false);
  expect(lint(b, [slot('numeric')]).ok).toBe(false);
  expect(lint(a, [slot('text')]).ok).toBe(false);
  expect(lint(a, slots)).toMatchObject({ ok: false, error: 'Unbound slot field' });
  expect(lint(a, slots, [{ inputs }])).toMatchObject({ ok: false, error: 'Unreachable criterion input' });
  expect(lint([a, b], slots, [{ inputs: [{ slotId: 't', path: '/missing' }] }]).ok).toBe(false);
  const host = { slotId: 's', fields: [{ path: '', kind: 'text', hostTextFallback: true }] } as const;
  const criteria = [{ inputs: [{ slotId: 's', path: '' }] }];
  expect(lint([], [host], criteria).ok).toBe(true);
  expect(lint([], [slot('attachment')], criteria).ok).toBe(true);
  expect(lint([], [slot('text')], criteria).ok).toBe(false);
  expect(lint(parseMkx('<Drag bindSlot="s"/>'), [slot('numeric')]).ok).toBe(false);
  expect(lint(parseMkx('<Drag bindSlot="s" mode="angle"/>'), [slot('numeric')]).ok).toBe(true);
});
