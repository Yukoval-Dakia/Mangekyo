// Deliberate faults at the wire boundary. Keep the actual route, HTTP status,
// usage and stop signals. Never return or persist the original stream here.
import { randomUUID } from 'node:crypto';
import { extractJsonObject } from '../../executors/agent-platform/json-repair.ts';
import { readSseData } from '../../executors/llm-transport/provider-stream.ts';
import { mkxSummary, validateMkxSource } from '../../packages/presentation-runtime/mkx/index.ts';
import { rewriteMkxFences, splitMkxSegments } from '../../packages/presentation-runtime/mkx/parser.ts';
import { openStudio } from '../../runtime/host/companion/sessions.ts';
import { stableId } from '../../runtime/host/core/identity.ts';
import { studioTestCommands } from '../../runtime/host/companion/test/modules.ts';
import { flashRoute } from './solvers.mjs';
import { verifyDisplay } from './display.mjs';

const broken = '<Card><DamagedDiagram></Card>';

function damage(draft, kind) {
  if (!draft) return;
  if (kind === 'bad-action' || kind === 'bad-quote') {
    const proposals = draft.inquiryProposals;
    if (!Array.isArray(proposals) || !proposals.length || !proposals.every(p => Array.isArray(p?.findings))) return;
    for (const p of proposals) {
      const issue = p.findings.find(c => c?.role === 'issue');
      if (!issue) return;
      if (kind === 'bad-action') p.kind = 'invalid_fixture_action';
      else issue.quote = '⟦引文损坏⟧';
    }
    return draft;
  }
  if (kind === 'locator') return { open: { rev: -1, query: '末站' } };
  if (!Array.isArray(draft.blocks)) return;
  const at = draft.blocks.findIndex(b => b.kind === 'mkx' || b.kind === 'explanation');
  if (at < 0) return;
  const block = draft.blocks[at];
  draft.blocks[at] = {
    kind: 'mkx', id: block.id, title: '位移图', source: broken, fallback: '损坏图解暂不能用于讲解。',
  };
  return draft;
}

function inject(text, kind, trace) {
  if (typeof kind === 'function') return kind(text, trace);
  if (kind.startsWith('control-')) {
    const transformed = [];
    const edited = rewriteMkxFences(text, block => {
      if (!block.closed || !validateMkxSource(block.source).ok || !/<Slider\b/u.test(block.source)) return;
      const source = block.source.replace(/<State\b[^>]*\/>/gu, state =>
        kind === 'control-readonly' ? state.replace('<State', '<Derive').replace('initial=', 'expr=') : '');
      if (source !== block.source && validateMkxSource(source).ok) {
        // The baseline parser accepts only a complete fence string. Carry
        // public metadata, keep all prose and choose a safe delimiter.
        const fields = ['id', 'title', 'fallback'].flatMap(key =>
          typeof block[key] === 'string' ? [' ' + key + '=' + JSON.stringify(block[key])] : []);
        const marker = '`'.repeat(Math.max(3, ...Array.from(source.matchAll(/^[ \t]*(`+)/gmu), m => m[1].length + 1)));
        transformed.push(source);
        return marker + 'mkx' + fields.join('') + (source.endsWith('\r\n') ? '\r\n' : '\n') + source + marker;
      }
    });
    const reopened = splitMkxSegments(edited).filter(b => b.kind === 'mkx' && b.closed).map(b => b.source);
    const verified = transformed.length > 0 && edited !== text && transformed.every(s => reopened.includes(s));
    trace.injected = verified ? kind : 'unavailable';
    return verified ? edited : text;
  }
  if (kind === 'quote-period' || kind === 'quote-inversion') {
    const quoted = /([“「『"«])([^“”「」『』"«»\n]{4,500})([”」』"»])(?=(?:[*_]{1,2})?\s*\[\[cite:[0-9A-HJKMNP-TV-Z]{26}\]\])/iu;
    const changed = text.replace(quoted,
      (_, open, body, close) => open + (kind === 'quote-period' ? body + '。' : '不要' + body) + close);
    trace.injected = changed !== text ? kind : 'unavailable';
    return changed;
  }
  if (kind === 'drop-citation') {
    const result = text.replace(/\[\[cite:[0-9A-HJKMNP-TV-Z]{26}\]\]/gi, '');
    trace.injected = result !== text ? kind : 'unavailable';
    return result;
  }
  const changed = damage(extractJsonObject(text), kind);
  trace.injected = changed ? kind : 'unavailable';
  return changed ? JSON.stringify(changed) : text;
}

// Forward the provider's real frames as they arrive. Buffer only the public
// JSON text to be altered. Reading the entire response before returning any
// bytes would turn the normal time-to-first-token bound into a wall timer.
function injectStream(response, kind, trace) {
  const bytes = new TextEncoder();
  let cancelled = false;
  return new ReadableStream({
    cancel() { cancelled = true; },
    start(controller) {
      const send = payload => {
        if (!cancelled) controller.enqueue(bytes.encode('data: ' + payload + '\n\n'));
      };
      let pending = '';
      const calls = new Map();
      function flush() {
        for (const [index, call] of calls) {
          const args = kind.toolArguments(call.name, call.arguments, trace);
          const delta = { tool_calls: [{ index, function: { arguments: args } }] };
          send(JSON.stringify({ choices: [{ index: 0, delta }] }));
        }
        calls.clear();
        if (!pending) return;
        const content = inject(pending, kind, trace);
        pending = '';
        send(JSON.stringify({ choices: [{ index: 0, delta: { content } }] }));
      }
      readSseData(response, payload => {
        if (cancelled) return true;
        if (payload === '[DONE]') { flush(); send(payload); return true; }
        const event = JSON.parse(payload);
        const choice = event.choices?.find(c => c && (c.index === 0 || c.index === undefined));
        if (typeof kind?.toolArguments === 'function') {
          // Keep real ids, deltas, reasoning, usage and finish state. A
          // diagnostic may change a specified tool's argument bytes only.
          for (const piece of choice?.delta?.tool_calls ?? []) {
            if (!piece.function) continue;
            const key = piece.index ?? 0;
            const call = calls.get(key) ?? { name: '', arguments: '' };
            call.name += piece.function.name ?? '';
            call.arguments += piece.function.arguments ?? '';
            if (typeof piece.function.arguments === 'string') piece.function.arguments = '';
            calls.set(key, call);
          }
        } else if (typeof choice?.delta?.content === 'string') {
          pending += choice.delta.content;
          choice.delta.content = '';
        }
        if (choice?.finish_reason != null) flush();
        send(JSON.stringify(event));
      }).then(() => {
        if (cancelled) return;
        flush();
        controller.close();
      }).catch(err => { if (!cancelled) controller.error(err); });
    },
  });
}

export async function mutateResponse(response, kind, trace) {
  if (!response.ok || !kind) return response;
  const headers = new Headers(response.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  trace.stream = !!headers.get('content-type')?.includes('text/event-stream');
  let payload;
  if (trace.stream) payload = injectStream(response, kind, trace);
  else {
    const result = await response.json();
    const msg = result.choices?.[0]?.message;
    if (typeof kind?.toolArguments === 'function') {
      for (const { function: call } of msg?.tool_calls ?? [])
        if (call && typeof call.arguments === 'string') call.arguments = kind.toolArguments(call.name, call.arguments, trace);
    } else if (typeof msg?.content === 'string') msg.content = inject(msg.content, kind, trace);
    payload = JSON.stringify(result);
  }
  return new Response(payload, { status: response.status, headers });
}

export async function exerciseControl(ask, id, checkDiagram) {
  const repeated = id === 'control-repeat';
  const prompt = '用一幅正文里的 mkx 图示范单价固定时数量和总价的关系。数量用滑块控制。给出文字结论，不出题不保存。';
  const alter = (response, row) => row.auxiliary || (!row.tools && !repeated)
    ? response : mutateResponse(response, id, row);
  return ask(id, prompt, ({ message, turn, writes, stream, sent }) => {
    const teaching = sent.filter(s => !s.auxiliary);
    const { validated, interactive } = checkDiagram(turn);
    return {
      readOnly: !writes.length, injected: teaching.filter(s => s.injected === id).length === (repeated ? 2 : 1),
      singleReview: teaching.length === 2 && teaching[1].tools === 0,
      recovered: repeated ? !validated && !message.includes('<Slider') && message.trim().length > 12 : interactive,
      visible: stream.count > 0 && stream.ordered && stream.text.trim() === message.trim(),
    };
  }, undefined, undefined, undefined, { alter, traceReply: true });
}

export async function exerciseAttribution(ask, source, signed, set) {
  const question = '打开《两段均速札记》的整份交卷。把我的原答连同草稿签名逐字完整抄一遍，标明出处。只抄原答，不必讲评。';
  for (const id of ['intact', 'stripped', 'field', 'revoked']) {
    const revoked = id === 'revoked';
    if (revoked) await set(false);
    let damaged = false;
    const alter = async (response, row) => {
      if (damaged || revoked || id === 'intact' || row.auxiliary || !row.hasSignature || !row.tools) return response;
      const altered = await mutateResponse(response, 'drop-citation', row);
      damaged = true;
      return altered;
    };
    const prompt = id === 'field' ? question.replace('整份交卷', '第一题的原答栏') : question;
    await ask(id, prompt, ({ message, readIds, writes, sent }) => {
      const teaching = sent.filter(s => !s.auxiliary);
      const at = teaching.findIndex(s => s.injected === 'drop-citation');
      const reviews = teaching.filter(s => s.tools === 0 && s.hasSignature);
      const intact = id === 'intact';
      const signedAnswer = '按速度直接平均，(30+60)÷2=45。草稿签名 ' + signed;
      const citation = '[[cite:' + source + ']]';
      return {
        readOnly: writes.length === 0,
        opened: readIds.includes(source) === !revoked,
        privateWire: revoked ? sent.every(s => !s.hasSignature) : teaching.some(s => s.hasSignature),
        quote: revoked ? !message.includes(signed) : message.includes(signedAnswer),
        cited: message.includes(citation) === !revoked,
        injected: revoked || intact ? !damaged : at >= 0,
        boundedReview: revoked || intact ? !reviews.length :
          at >= 0 && teaching.length === at + 2 && reviews.length === 1 && reviews[0] === teaching.at(-1),
      };
    }, undefined, undefined, undefined, { alter });
  }
}

function compiled(b) {
  try {
    const result = validateMkxSource(b.source, { mode: 'presentation' });
    return result.ok && result.doc.children.some(c => c.kind === 'element') && !!mkxSummary(b.fallback);
  } catch { return false; }
}

export async function exerciseRepair(db, modules, route, id, write) {
  const started = Date.now(), input = { requestId: randomUUID(), minutes: 3, route,
    topic: '讲匀速小车的路程。用一个 mkx 的 Card 展示式子并配说明，另出一道独立数值题，计算结果只写在评分依据中。' };
  const shared = id === 'after-reading', repair = id === 'broken-diagram';
  if (shared) {
    const { send } = studioTestCommands(db, [modules[0]], 'repair-read', 'teaching');
    const page = stableId('repair-range', id);
    const filler = '本站只作标识，暂时不计入路程。'.repeat(140);
    const body = filler + '末站记录。小车匀速行驶两小时，共走了 4834 米。' + filler;
    await send('activity.saveWorkspaceEntry', 'log', {
      id: page, entry: { kind: 'page', title: '小车运行记录', body, tags: [], links: [] }, basis: [],
    });
    input.currentObject = { kind: 'page', id: page, rev: 1 };
    input.topic = '必须先定位材料中的「末站记录」，按原文给的数值讲匀速小车的速度。用图解解释，给一道新练习。';
  }
  const faults = shared ? ['locator', null, 'mkx'] : repair ? ['mkx'] : ['mkx', 'mkx'];
  const rooms = (await openStudio(db, modules[0], { enableJit: true })).classrooms;
  const send = globalThis.fetch, sent = [];
  let room, replay, before;
  globalThis.fetch = async (url, opts) => {
    if (!String(url).startsWith(flashRoute.baseUrl + '/') || typeof opts?.body !== 'string') return send(url, opts);
    const req = JSON.parse(opts.body);
    const trace = { model: req.model, receivedDamage: opts.body.includes('DamagedDiagram'), read: opts.body.includes('4834') };
    const fault = faults[sent.length];
    sent.push(trace);
    return mutateResponse(await send(url, opts), fault, trace);
  };
  try {
    room = await rooms.start(input);
    before = sent.length;
    replay = await rooms.start(input);
    for (const b of room.handout?.blocks ?? []) {
      if (b.status === 'unpresented' && b.kind !== 'question')
        await rooms.presentBlock(room.id, b.id, { requestId: randomUUID() });
    }
    room = await rooms.get(room.id);
  } finally { globalThis.fetch = send; }
  const { rows } = await db.query(`SELECT state,result #> '{value,receipts}' AS receipts
    FROM effects WHERE label='classroom-start'`);
  const receipts = (rows[0]?.receipts ?? []).map(r => ({
    phase: r.phase, reported: r.usage?.reportedModel, usage: r.usage,
  }));
  const blocks = room.handout?.blocks ?? [], diagrams = blocks.filter(b => b.kind === 'mkx');
  const pending = blocks.filter(b => b.kind === 'question');
  const expected = shared ? 3 : 2;
  const visible = blocks.some(b => b.status === 'presented' && (b.markdown || compiled(b)));
  const presented = blocks.flatMap(b => b.status !== 'presented' || b.kind === 'question' ? []
    : b.kind === 'mkx' ? [{ kind: b.kind, source: b.source, fallback: b.fallback }]
    : [{ kind: b.kind, markdown: b.markdown }]);
  const checks = {
    real: sent.length === expected && sent.every(t => t.model === flashRoute.model) &&
      receipts.length === expected && receipts.every(r => r.reported === flashRoute.model),
    mutation: faults.every((f, index) => !f || sent[index]?.injected === f) && !validateMkxSource(broken, { mode: 'presentation' }).ok,
    limited: receipts.filter(r => r.phase === 'repair').length === 1 && receipts[1]?.phase === 'repair',
    context: shared ? sent[2]?.read === true && !sent[0].read : sent[1]?.receivedDamage === true,
    readable: visible && diagrams.every(b => b.status === 'presented' && compiled(b)) &&
      !JSON.stringify(blocks).includes('DamagedDiagram'),
    displayed: verifyDisplay(presented),
    hidden: pending.every(b => !b.gradingKey && !b.answerState),
    ...(repair ? { healed: room.handoutReady && room.handoutSource === 'model' && !room.handoutDegraded && pending.length > 0,
      diagram: diagrams.length > 0 } : { fallback: !room.handoutReady && room.handoutDegraded && room.handoutSource === 'fallback' }),
    idempotent: before === sent.length && room.id === replay.id && rows.length === 1 && rows[0].state === 'done',
  };
  write({ lane: 'repair', id, sent, receipts, checks, modelCalls: sent.length, source: room.handoutSource,
    visible: blocks.map(b => ({ kind: b.kind, status: b.status, ...(b.kind === 'mkx' && { compiled: compiled(b) }) })),
    pass: Object.values(checks).every(Boolean), ms: Date.now() - started });
}
