import { readSseData } from '../../executors/llm-transport/provider-stream.ts';
import { conversationTitleSkill } from '../../runtime/host/companion/sessions.ts';
import { flashRoute as route } from './solvers.mjs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { testDatabaseUrl } from '../../kernel/test/learner-database.ts';
import {
  attachPgNotificationListener, getDbNotificationBus, sendPgNotify, TURN_STREAM_CHANNEL,
} from '@mangekyo/kernel/host-api';

// Observe the delivery channel used by the web session. Keep only this
// synthetic turn and drain earlier notifications before testing its result.
export async function observeReply(db, pending, deliver) {
  const { Client } = createRequire(new URL('../../kernel/package.json', import.meta.url))('pg');
  const stop = await attachPgNotificationListener(db, () => new Client({ connectionString: testDatabaseUrl }),
    undefined, [TURN_STREAM_CHANNEL]);
  const bus = getDbNotificationBus(db);
  const barrier = randomUUID();
  const received = Promise.withResolvers();
  const chunks = [];
  const detach = bus.subscribe(bus.channelName(TURN_STREAM_CHANNEL), raw => {
    if (!raw) return;
    const event = JSON.parse(raw);
    if (event.barrier === barrier) received.resolve();
    if (event.session === pending.id && event.turnId === pending.currentTurnId && typeof event.delta === 'string')
      chunks.push({ seq: event.seq, delta: event.delta });
  });
  let timer;
  try {
    const sent = await deliver();
    await sendPgNotify(db, TURN_STREAM_CHANNEL + '_', JSON.stringify({ barrier }), { scopedToStore: true });
    timer = setTimeout(() => received.reject(new Error('未收到本轮边界事件')), 5000);
    await received.promise;
    return { sent, stream: {
      count: chunks.length, ordered: chunks.every((c, i) => c.seq === i), text: chunks.map(c => c.delta).join(''),
    } };
  } finally {
    clearTimeout(timer);
    detach();
    stop();
  }
}

// Observe a synthetic run's completion boundary without taking over the
// reader, recording generated prose or extending the lifetime of the stream.
function observeStream(response, row, start) {
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) return response;
  const monitor = new TransformStream();
  const sink = monitor.writable.getWriter();
  let frames = 0, closed = false;
  const watched = readSseData(new Response(monitor.readable), data => {
    frames++;
    if (data === '[DONE]') { row.completed = true; return; }
    try {
      const frame = JSON.parse(data);
      if (typeof frame.model === 'string' && frame.model.length) {
        if (frame.model !== route.model) row.otherResponseModel = true;
        else row.responseModel = route.model;
      }
      const finish = frame.choices?.[0]?.finish_reason;
      if (finish) row.finish = ['stop', 'length', 'tool_calls', 'content_filter'].includes(finish) ? finish : 'other';
      if (frame.error) row.providerError = true;
      const used = frame.usage?.completion_tokens;
      if (Number.isSafeInteger(used)) row.completionTokens = used;
      const reasoning = frame.usage?.completion_tokens_details?.reasoning_tokens;
      if (Number.isSafeInteger(reasoning)) row.reasoningTokens = reasoning;
    } catch { row.malformed = true; }
  }).catch(() => { row.monitorIncomplete = true; });
  const reader = response.body.getReader();
  async function end() {
    if (closed) return;
    closed = true;
    await sink.close().catch(() => {});
    await watched;
    row.frames = frames;
    row.elapsedMs = Math.round(performance.now() - start);
  }
  const observed = new ReadableStream({
    async pull(controller) {
      try {
        const part = await reader.read();
        if (closed) return;
        if (part.done) { await end(); controller.close(); return; }
        if (!row.monitorIncomplete) await sink.write(part.value).catch(() => {});
        controller.enqueue(part.value);
      } catch (error) {
        if (closed) return;
        row.disconnected = true;
        await end();
        controller.error(error);
      }
    },
    async cancel(reason) {
      if (!row.completed) row.consumerCancelled = true;
      await Promise.allSettled([end(), reader.cancel(reason)]);
    },
  });
  return new Response(observed, { status: response.status, statusText: response.statusText, headers: response.headers });
}

// A later model request can repeat every tool result in the conversation.
// Keep an opaque ordinal across resumes, never export provider call ids.
const toolOrdinals = new Map();
function selectionTrace(part) {
  const encoded = typeof part === 'string' && part.length <= 2048 && part.trimStart().startsWith('{');
  if (encoded) {
    try { part = JSON.parse(part); } catch { return { partShape: 'invalid' }; }
  }
  if (part === 'catalog') return { focus: 'catalog' };
  if (['latest', 'previous', 'same', 'opposite'].includes(part?.contrast)) return {
    encoded, contrast: part.contrast, focus: ['both', 'question', 'answer'].includes(part.field) ? part.field : 'invalid',
    ...(Number.isInteger(part.minDays) && { minDays: part.minDays }),
  };
  if (typeof part === 'string' && !encoded) {
    const role = ['whole', 'submission', 'assessment', 'image_crop', 'mixed'].includes(part)
      ? part : part.startsWith('block:') ? 'block' : part.startsWith('question:') ? 'question-number' : 'other';
    return { partShape: 'string', role };
  }
  if (!part?.sample && !part?.samples && !Number.isInteger(part?.number)) return { partShape: typeof part };
  return {
    ...(Array.isArray(part.samples) && { batch: part.samples.length }),
    encoded, partShape: Object.keys(part).sort(), focus: part.field ?? 'sample',
    locator: part.query !== undefined ? 'query' : part.start !== undefined ? 'start' : 'preview',
  };
}

function toolOutcomes(messages, targets, markers) {
  const outcomes = [];
  for (const msg of messages) {
    if (msg.role !== 'tool' || typeof msg.content !== 'string') continue;
    const call = messages.flatMap(m => m.tool_calls ?? []).find(c => c.id === msg.tool_call_id);
    if (!call?.id) continue;
    if (!toolOrdinals.has(call.id)) toolOrdinals.set(call.id, toolOrdinals.size + 1);
    const ordinal = toolOrdinals.get(call.id);
    try {
      const report = JSON.parse(msg.content);
      const { ok, code, field, selfHeal, outcome, questionClosed, next, message, fieldResults, data } = report;
      const items = data?.items ?? report.items;
      const args = JSON.parse(call.function.arguments);
      const fields = Object.keys(args);
      const { action, kind, category, scope } = args;
      const exactQuote = typeof args.quote_excerpt === 'string' &&
        messages.some(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes(args.quote_excerpt));
      outcomes.push({ ordinal, tool: call.function.name, ok, code, field, recovery: selfHeal?.code,
        ...(call.function.name === 'mount_artifact' && {
          mountFailures: report.mountFailures, retryable: report.retryable,
          corrections: report.corrections?.map(c => c.field),
          drawing: typeof args.view?.drawingId === 'string', misplaced: typeof args.drawingId === 'string',
          continued: Boolean(data?.drawing?.view?.drawingId && data.drawing.view.drawingId === args.view?.drawingId &&
            data.drawing.view.revision === args.view.revision && data.drawing.lastPoint),
        }),
        ...(call.function.name === 'find_tools' && {
          exactArtifact: args.query === 'mount_artifact', resultBytes: Buffer.byteLength(msg.content),
          example: ['stroke', 'curve', 'shadow', 'steps'].includes(args.example) ? args.example : undefined,
        }),
        ...(markers && { visible: Object.keys(markers).filter(key => msg.content.includes(markers[key])) }),
        ...(call.function.name === 'call_discovered_tool' && { action: args.tool }),
        ...(targets && ['inspect_surface', 'manage_offering'].includes(args.tool) && {
          target: Object.keys(targets).find(key => targets[key] === args.arguments?.target) ?? 'other',
        }),
        ...(call.function.name === 'search_learning' && args.submittedOn && { dated: true }),
        ...(call.function.name === 'open_learning' && { lens: args.lens ?? 'raw',
          refs: Array.isArray(args.refs) ? args.refs.length : typeof args.refs, ...(code && { keys: fields }),
          ...(args.lens === 'trajectory' && { focus: 'contrast' }), ...selectionTrace(args.part),
          ...(Array.isArray(items) && items.some(i => i?.lens === 'trajectory' && Array.isArray(i.catalog)) &&
            { lens: 'trajectory', focus: 'catalog' }) }),
        ...(call.function.name === 'read_context' && { intent: args.intent,
          ...(typeof args.section === 'string' && { section: args.section }),
          ...(data?.data && { regions: Object.keys(data.data).sort() }),
          ...(['quote', 'paraphrase', 'apply'].includes(args.methodUse) && { use: args.methodUse }),
          ...(args.intent === 'history' && { filtered: typeof args.query === 'string' && Boolean(args.query.trim()) }),
          ...(args.methodRef !== undefined && { selectedMethod: /^m[1-9][0-9]{0,2}$/u.test(args.methodRef) ? args.methodRef : true }) }),
        ...(next?.tool && { next: next.tool, nextIntent: next.args?.intent }),
        ...(call.function.name === 'save_belief' && ok === false && typeof message === 'string' && { cause: message.slice(0, 80) }),
        ...(call.function.name === 'ask_learner' && {
          ...(code && { layout: typeof args.promptMkx, markup: typeof args.promptMkx === 'string' && /[<>{}&]/u.test(args.promptMkx),
            keyShape: Object.keys(args.numeric ?? args.check ?? {}), dual: !!args.numeric && !!args.check,
            kinds: args.slots?.flatMap?.(s => s?.fields?.map?.(f => f.kind) ?? []) }),
          intent: args.intent, outcome, questionClosed, alternatives: args.check?.contrasts?.length ?? args.numeric?.distinguish?.length,
          ...(args.numeric && { verification: args.numeric.distinguish === false ? 'correctness' : 'contrast' }),
          ...(args.experiment && { verification: 'experiment', alternatives: args.experiment.alternatives?.length }),
          ...(report.comparison && { joint: report.comparison.match, support: report.comparison.support,
            focusPresent: Boolean(report.comparison.focus) }),
          fields: fieldResults?.map(f => f.match ? 'met' : f.candidateFocus ? 'candidate' :
            f.candidateFocus === null ? 'unmatched' : 'different'),
        }),
        ...(call.function.name === 'save_belief' && { fields, action, kind, category, scope, exactQuote }) });
    } catch { outcomes.push({ ordinal, tool: call.function.name, status: 'unparsed' }); }
  }
  return outcomes;
}

// Observe the outbound boundary for this isolated CLI process. Send the original
// request unchanged, collect no message bodies, credentials or model reasoning.
export async function observeTeachingRequests(signature, run, replacement, markers, targets, alter) {
  const sent = [];
  const send = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    if (String(url).startsWith(route.baseUrl + '/') && typeof init?.body === 'string') {
      const request = JSON.parse(init.body);
      if (request.model === route.model && Array.isArray(request.messages)) {
        const requestId = init.headers?.get?.('x-client-request-id');
        const systems = request.messages.filter(m => m.role === 'system' || m.role === 'developer');
        const lines = systems.flatMap(m => typeof m.content === 'string' ? m.content.split('\n') : []);
        const line = lines.findLast(s => s.startsWith('{') && s.includes('"latestAsk"') && s.includes('"decision"'));
        const row = {
          ...(requestId?.startsWith(conversationTitleSkill.id + '-') && { auxiliary: 'session-title' }),
          hasSignature: init.body.includes(signature), tools: request.tools?.length ?? 0, model: request.model,
          methodsOffered: request.tools?.some(t => t.function?.name === 'read_context' &&
            t.function.parameters?.properties?.methodRef !== undefined) ?? false,
          contrastsOffered: request.tools?.some(t => t.function?.name === 'ask_learner' &&
            t.function.parameters?.properties?.numeric !== undefined) ?? false,
          ...(markers && { observed: Object.fromEntries(Object.entries(markers).map(([k, v]) => [k, init.body.includes(v)])) }),
          toolBytes: Buffer.byteLength(JSON.stringify(request.tools ?? [])),
          ...(request.tools?.length && !sent.length && { schemas: Object.fromEntries(request.tools.map(tool =>
            [tool.function.name, Buffer.byteLength(JSON.stringify(tool))])) }),
          systemBytes: Buffer.byteLength(JSON.stringify(systems)), outcomes: toolOutcomes(request.messages, targets, markers),
        };
        if (replacement) row.hasReplacement = init.body.includes(replacement);
        if (line) {
          try {
            const { stopQuestions, canAsk, canMount, canInlineMkx, decision, numericAnswerOnly, currentCheck } = JSON.parse(line);
            Object.assign(row, { stopQuestions, canAsk, canMount, canInlineMkx, move: decision?.move,
              askOffered: request.tools?.some(t => t.function?.name === 'ask_learner') ?? false, canProbe: decision?.canProbe,
              belief: decision?.belief, currentCheck, independentSuccess: decision?.evidence?.independentSuccess,
              recentOutcome: decision?.evidence?.recentOutcome, transfer: decision?.evidence?.independentTransfer, numericAnswerOnly });
          } catch { /* Missing capability metadata stays unknown. */ }
        }
        row.requestBytes = Buffer.byteLength(init.body);
        row.streaming = request.stream === true;
        const cap = request.max_completion_tokens ?? request.max_tokens;
        if (Number.isSafeInteger(cap)) row.outputLimit = cap;
        if (['low', 'medium', 'high', 'minimal'].includes(request.reasoning_effort)) row.effort = request.reasoning_effort;
        row.undoOnWire = request.messages.some(m => m.role === 'tool' && typeof m.content === 'string' &&
          /"undo_token"\s*:\s*"[^"]+"/u.test(m.content));
        sent.push(row);
        const started = performance.now();
        return send(url, init).then(response => {
          row.httpStatus = response.status;
          row.headerMs = Math.round(performance.now() - started);
          const observed = (markers?.originalEvidence || markers?.private) && row.streaming ?
            observeStream(response, row, started) : response;
          return alter ? alter(observed, row, sent.length) : observed;
        }, error => {
          row.transport = init.signal?.aborted ? 'aborted' : 'unavailable';
          throw error;
        });
      }
    }
    return send(url, init);
  };
  try { await run(); } finally { globalThis.fetch = send; }
  return sent;
}
