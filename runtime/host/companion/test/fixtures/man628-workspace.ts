import { vi } from 'vitest';
import { factId, type Db, type Revision } from '@mangekyo/kernel/host-api';
import { externalSelectionFactId, externalSelectionWitness } from '@mangekyo/module-capture/views/external-selection';
import { prepareExternalIngest } from '@mangekyo/module-capture/views/external-source';
import { captureSourceCommand } from '@mangekyo/module-capture/views/source';
import { openCarePause } from '../../../core/care-pause.ts';
import { externalSourceRecipient, openStudioExternalSourceHost } from '../../../core/external-source-host.ts';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { stableId, studioLearner } from '../../../core/identity.ts';
import { createLearnerContextAssembler } from '../../../knowledge/learner-context.ts';
import { encodePassageRef } from '../../../knowledge/bus-passage-ref.ts';
import { saveBusAnnotation } from '../../../knowledge/bus-surface.ts';
import type { WorkspaceSourceRecipient } from '../../../knowledge/source-read.ts';
import { openLearningTools } from '../../learning-tools.ts';
import { openWorkspaceAccess } from '../../workspace-access.ts';
import { openWorkspaceTools } from '../../workspace-agent.ts';
import { loadStudioTestModules, studioTestCommands } from '../modules.ts';
import { mutateFactAccess, seedStudioFact } from './studio-pg.ts';

type Tool = Parameters<ReturnType<typeof openLearningTools>['execute']>[0];
type MakeToolsOptions = {
  maySend?: WorkspaceSourceRecipient;
  admitPersonalRecall?: () => boolean;
  readContext?: Parameters<typeof openLearningTools>[0]['readContext'];
};
type RuleItem = { id: string; title: string; teaching: boolean; category: string };

export async function openMan628WorkspaceHarness(db: Db) {
  const [activity, capture, content, plan, companion] = await loadStudioTestModules(
    'activity', 'capture', 'content', 'plan', 'companion',
  );
  const access = openWorkspaceAccess(db, activity, content, capture, plan);
  const { send, sendAs } = studioTestCommands(
    db,
    [activity, capture, content, plan, companion],
    'm628-rule',
    'storage',
  );
  const tracked = new Set<string>();
  let step = 0;
  let careActive = false;

  const makeTools = (turnLabel: string, options: MakeToolsOptions = {}) => {
    const turn = stableId(turnLabel);
    const maySend = options.maySend ?? (() => true);
    const workspace = openWorkspaceTools({
      db, turn, prior: [], authorize: async () => {}, maySend,
      track: witness => tracked.add(witness.id),
    });
    return openLearningTools({
      db, turn, workspace, manageBeliefs: false, maySend,
      authorize: async () => {},
      trackRetention: () => {},
      authorizeRemote: async () => true,
      track: (witness: { id: string }) => tracked.add(witness.id),
      onDelivered: () => {},
      saveBelief: async () => '',
      readContext: options.readContext ?? (async () => undefined),
      ...(options.admitPersonalRecall && { admitPersonalRecall: options.admitPersonalRecall }),
    });
  };
  const writeTools = makeTools('m628-write-turn');
  const readTools = makeTools('m628-next-turn');

  const runOn = (
    target: ReturnType<typeof makeTools>,
    name: Tool,
    args: Record<string, unknown>,
  ) => target.execute(name, args, {
    step: ++step,
    handles: {},
    receiveImage: () => {},
    priorRead: Promise.resolve(),
  });
  const run = (name: Tool, args: Record<string, unknown>) => runOn(readTools, name, args);
  const callOn = async (
    target: ReturnType<typeof makeTools>,
    name: Tool,
    args: Record<string, unknown>,
  ) => {
    const result = await runOn(target, name, args);
    if (!result.ok) throw new Error(JSON.stringify(result));
    return result.data as Record<string, any>;
  };
  const call = (name: Tool, args: Record<string, unknown>) => callOn(readTools, name, args);
  const writeManage = (args: Record<string, unknown>) =>
    callOn(writeTools, 'manage_activity', args);
  const saveRule = (key: string, input: Record<string, unknown>) =>
    send('plan.saveRule', key, input);
  const listRules = async () =>
    (await access.list(new URLSearchParams({ category: 'rule' }))).items as RuleItem[];
  const setTeaching = (id: string, expectedRev: number, enabled: boolean) =>
    access.setTeaching(id, { expectedRev, enabled });
  const search = (args: Record<string, unknown>) => call('search_learning', args);
  const open = (id: string) => call('open_learning', { refs: id });
  const openOn = (target: ReturnType<typeof makeTools>, id: string) =>
    runOn(target, 'open_learning', { refs: id });
  const canOpen = async (id: string, target?: ReturnType<typeof makeTools>) =>
    (await openOn(target ?? readTools, id)).ok === true;
  const hits = async (query: string) => {
    const result = await call('search_learning', { query, kind: 'note' });
    return (result.results as { id: string }[]).map(item => item.id);
  };
  const rendered = async (timeZone: string) => {
    const assembled = await db.snapshot({ learner: studioLearner }, tx =>
      createLearnerContextAssembler(tx).assemble({
        surface: 'copilot',
        privacyProfile: 'standard',
        purposeMask: ['teaching'],
        recipientCheck: async () => true,
        now: '2026-12-18T23:30:00.000Z',
        timeZone,
      }));
    return assembled.blocks.map(block => block.renderedText).join('\n');
  };
  const seedPage = async (key: string, text: string) => {
    const id = stableId(key);
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, id, 'content.textbookPage', {
        title: `原文${key}`,
        basis: [],
        blocks: [
          { id: 'p1', parentId: null, body: { kind: 'text', text } },
          { id: 'p2', parentId: null, body: { kind: 'text', text: '第二段。' } },
        ],
      }, ['storage', 'teaching'])));
    return id;
  };
  const refFor = (source: string, rev = 1, block = 'p1') =>
    encodePassageRef({ v: 1, id: factId(source), rev: rev as Revision, g: 'block', b: block });
  const annotate = async (
    requestId: string,
    sourceId: string,
    ref: string,
    note: string,
    kind: 'note' | 'highlight' = 'note',
  ) => {
    const result = await saveBusAnnotation(db, { requestId, sourceId, ref, kind, note });
    return (result as { annotation: { id: string } }).annotation.id;
  };
  const deleteAnnotation = async (
    requestId: string,
    sourceId: string,
    ref: string,
    annotationId: string,
  ) => saveBusAnnotation(db, { requestId, sourceId, ref, annotationId, delete: true });
  const externalRecipient = (recipient: string) => externalSourceRecipient(recipient);

  const seedExternalAnnotation = async (recipient = 'studio:model:m628-ext') => {
    const externalHost = openStudioExternalSourceHost(db, capture);
    const connector = externalHost.registry.list().find(c => c.descriptor.kind === 'source')!;
    const pageId = '11111111-1111-1111-1111-111111111111';
    const blockId = '22222222-2222-2222-2222-222222222222';
    const selection = {
      learner: studioLearner,
      id: 'm628-ext-sel',
      connectorId: connector.descriptor.id,
      selectionEpoch: '1',
      active: true,
      root: { kind: 'page' as const, id: pageId },
      preset: 'learning' as const,
      recipients: [{ id: recipient, purpose: 'teaching' }],
      continuity: [
        { id: studioLearner, purpose: 'storage', sinceEpoch: '1' },
        { id: recipient, purpose: 'teaching', sinceEpoch: '1' },
      ],
    };
    const ingest = await prepareExternalIngest(selection, {
      root: selection.root,
      dispatch: externalSelectionWitness(selection),
      resourceId: selection.root.id,
      title: '外部笔记',
      lastEditedTime: '2026-12-01T08:00:00.000Z',
      blocks: [
        { id: blockId, parentId: null, text: '关键外段', body: { type: 'paragraph', data: {} } },
        {
          id: '33333333-3333-3333-3333-333333333333',
          parentId: null,
          text: '外部第二段',
          body: { type: 'paragraph', data: {} },
        },
      ],
    }, '2026-12-01T08:00:00.000Z', connector.descriptor.id);
    const selectionId = await externalSelectionFactId(studioLearner, selection.id);
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(
        tx,
        tick,
        selectionId,
        'capture.externalSelection',
        { ...selection, id: selection.id, selectionEpoch: '1' },
        ['storage'],
      )));
    await sendAs(captureSourceCommand, 'm628-ext-ingest', ingest as never, 'learner', 'storage');
    const annotationId = await annotate(
      'm628-ext-ann',
      ingest.id,
      encodePassageRef({
        v: 1,
        id: factId(ingest.id),
        rev: 1 as Revision,
        g: 'block',
        b: blockId,
      }),
      '外部批注',
    );
    await setTeaching(annotationId, 1, true);
    const check = vi.spyOn(connector, 'confirmResourceAccess').mockResolvedValue('authorized');
    return {
      annotationId,
      ingestId: ingest.id,
      setOutcome: (outcome: 'authorized' | 'unconfirmed' | 'withdrawn') => {
        check.mockResolvedValue(outcome);
      },
    };
  };

  const seedUnverifiableAnnotations = async () => {
    const now = new Date().toISOString();
    const seedAnnotation = async (
      key: string,
      sourceId: string,
      ref: string,
      quote: string,
      note: string,
    ) => {
      const annotationId = factId(stableId('m628-unverified', key));
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
        seedStudioFact(tx, tick, annotationId, 'activity.passageAnnotation', {
          annotationId,
          sourceId,
          requestId: `m628-unverified-${key}`,
          kind: 'note',
          ref,
          rev: 1,
          anchor: { quote },
          createdAt: now,
          updatedAt: now,
          note,
          basis: [{ id: sourceId, rev: 1, epoch: '0' }],
        }, ['storage', 'teaching'])));
      return annotationId;
    };

    const spoilerSource = stableId('m628-spoiler-source');
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, spoilerSource, 'content.textbookPage', {
        title: '剧透原文',
        basis: [],
        blocks: [{ id: 'answer', parentId: null, body: { kind: 'text', text: '禁止剧透摘录' } }],
      }, ['storage', 'teaching'])));
    const spoilerRef = encodePassageRef({
      v: 1,
      id: factId(spoilerSource),
      rev: 1 as Revision,
      g: 'block',
      b: 'answer',
    });
    const spoilerAnnotation = await seedAnnotation(
      'spoiler',
      spoilerSource,
      spoilerRef,
      '禁止剧透摘录',
      '剧透批注不应显示',
    );

    const mismatchSource = await seedPage('m628-mismatch-source', '甲段正文');
    const mismatchRef = encodePassageRef({
      v: 1,
      id: factId(stableId('m628-other-source')),
      rev: 1 as Revision,
      g: 'block',
      b: 'other',
    });
    const mismatchAnnotation = await seedAnnotation(
      'mismatch',
      mismatchSource,
      mismatchRef,
      '伪造摘录',
      '错源批注不应显示',
    );

    return [
      { id: spoilerAnnotation, secret: '禁止剧透摘录', note: '剧透批注不应显示' },
      { id: mismatchAnnotation, secret: '伪造摘录', note: '错源批注不应显示' },
    ];
  };

  const restrictToStorage = (ids: string | readonly string[]) =>
    mutateFactAccess(db, ids, { purpose: ['storage'], bumpEpoch: true });
  const revisePage = async (sourceId: string, text: string) => {
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      const data = {
        title: '新原文',
        basis: [],
        blocks: [{ id: 'p1', parentId: null, body: { kind: 'text', text } }],
      };
      await tx.query(
        `INSERT INTO fact_revs
          (learner_id, fact_id, rev, kind, author, command_id, tick, data, purpose, sticky)
         VALUES ($1, $2, 2, $3, $4, $5, $6, $7, $8, false)`,
        [
          studioLearner,
          sourceId,
          'value',
          'learner',
          stableId('m628-ann-rev2'),
          tick,
          JSON.stringify(data),
          ['storage', 'teaching'],
        ],
      );
      await tx.query(
        'UPDATE facts SET current_rev=2, changed_tick=$3 WHERE learner_id=$1 AND id=$2',
        [studioLearner, sourceId, tick],
      );
    }));
  };
  const holdFact = (id: string) => db.tx({ learner: studioLearner }, tx =>
    tx.withLearnerWrite(tick => seedStudioFact(
      tx,
      tick,
      stableId('m628-ann-hold', id),
      memoryHoldType,
      { target: id, held: true },
      ['storage'],
    )));

  const seedPlanRules = async (day: string) => {
    const past = await writeManage({
      action: 'reconcile_schoolwork',
      topic: '数学卷',
      minutes: 30,
      date: day,
      timeZone: 'UTC',
    });
    const storm = await writeManage({
      action: 'report_overload',
      sentence: '今天作业太多',
      date: day,
      timeZone: 'UTC',
    });
    const exam = stableId('m628-exam');
    const budget = stableId('m628-budget');
    const rest = stableId('m628-rest');
    await saveRule('exam', {
      id: exam,
      expectedRev: null,
      data: { kind: 'exam', date: '2027-02-01', title: '远期期末', scope: ['物理'], weights: [] },
    });
    await saveRule('budget', {
      id: budget,
      expectedRev: null,
      data: { kind: 'daily_budget', minutes: 90 },
    });
    await saveRule('rest', {
      id: rest,
      expectedRev: null,
      data: { kind: 'rest_weekday', weekday: 0 },
    });
    return {
      schoolId: past.ruleId as string,
      stormId: storm.ruleId as string,
      exam,
      budget,
      rest,
    };
  };
  const rescheduleExam = (exam: string, key: string, expectedRev: number, date: string) =>
    saveRule(key, {
      id: exam,
      expectedRev,
      data: { kind: 'exam', date, title: '改期考试', scope: ['物理'], weights: [] },
    });
  const openContents = async (ids: readonly string[]) => Object.fromEntries(await Promise.all(
    ids.map(async id => [id, await open(id)]),
  ));
  const makeExternalTools = (recipient = 'studio:model:m628-ext') => ({
    tools: makeTools('m628-ext-turn', { maySend: externalRecipient(recipient) }),
    wrong: makeTools('m628-ext-wrong', { maySend: externalRecipient('studio:model:other') }),
  });
  const pausedRecallProbe = (secret = 'MAN628照护暂停秘密不应泄漏', turnLabel = 'm628-care-turn') => {
    let admitted = 0;
    let readCalls = 0;
    const tools = makeTools(turnLabel, {
      admitPersonalRecall: () => {
        admitted += 1;
        return !careActive;
      },
      readContext: async () => {
        readCalls += 1;
        return {
          intent: 'planning',
          data: { todo: [{ title: secret }] },
          omitted: [],
        } as never;
      },
    });
    return {
      secret,
      read: (intent: string) => runOn(tools, 'read_context', { intent }),
      readMany: (intents: readonly string[]) => Promise.all(
        intents.map(intent => runOn(tools, 'read_context', { intent })),
      ),
      stats: () => ({ admitted, readCalls }),
    };
  };
  const care = openCarePause(db, companion);
  const pauseCare = async () => {
    careActive = (await care.pause('m628-care')).active;
    return careActive;
  };

  return {
    id: (label: string) => stableId(label),
    send,
    tracked,
    makeTools,
    runOn,
    run,
    call,
    writeManage,
    saveRule,
    listRules,
    setTeaching,
    search,
    open,
    openOn,
    canOpen,
    hits,
    rendered,
    seedPage,
    refFor,
    annotate,
    deleteAnnotation,
    externalRecipient,
    seedExternalAnnotation,
    seedUnverifiableAnnotations,
    restrictToStorage,
    revisePage,
    holdFact,
    seedPlanRules,
    rescheduleExam,
    openContents,
    makeExternalTools,
    pausedRecallProbe,
    pauseCare,
  };
}
