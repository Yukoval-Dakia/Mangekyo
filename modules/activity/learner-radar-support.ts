import {
  derivationId,
  listFactsStatus,
  listSlotStates,
  readSlotDerivations,
  type ExternalSourceRecipient,
  type FactSnapshot,
  type ManifestInput,
  type ReadTransaction,
  type Tick,
} from '@mangekyo/kernel';
import { posttestOpensAt, posttestSubmissionType, retentionPaperType } from './views/retention-posttest.ts';
import { recordAt, tryOr } from './validation.ts';
import { retentionEvidenceLink } from './views/workspace.ts';
import { isStandaloneWorkbookPaper, workbookAttemptType, workbookPaper, workbookPaperType } from './views/workbook-values.ts';

export type RadarSlot = Extract<ManifestInput, { kind: 'slot' }>;
type FactInput = Extract<ManifestInput, { kind: 'fact' }>;
export type RetentionBasis = { slot: RadarSlot; facts: FactInput[] };
export type Access = { callerPurpose: string; maySend: any };
type RadarAccess = { callerPurpose: string; maySend: ExternalSourceRecipient };
type SourceTrack = (fact: FactSnapshot, mode?: 'pinned' | 'following') => void;
type Selection = any;
type RetentionForecast = any;

export function createLearnerRadarSupport(deps: Record<string, any>) {
  const {
    purpose,
    forecastType,
    reconciliationType,
    guardAccess,
    readCurrentValueDerivations,
    revalidateManifest,
    parseManifest,
    retentionHistoryValid,
    checkExternalSourceFact,
    whenAvailable,
    projectRetentionRead,
    classifyFrozenCrossing,
    projectForgettingRisks,
    radarArguments,
    isSourceFactId,
    readLearningOverview,
    radarOverview,
    radarInventory,
    workspaceQuery,
    readRadarTodo,
  } = deps;
  const candidateLimit = 16;
  const detailLimit = 3;
  const unknown = { state: 'unknown' } as const;
  const isRadarRetentionSlot = (type: string) => type === forecastType || type === reconciliationType;
  const retentionDeriverPrefix = (type: string) =>
    type === forecastType ? 'learner/retention-forecast@' : 'learner/retention-reconciliation@';
  const currentSelections = (tx: ReadTransaction, type: string, id?: string, key?: string) =>
    readCurrentValueDerivations(tx, type, id || key ? 1 : candidateLimit, id, key, retentionDeriverPrefix(type));

  async function validRetentionManifest(tx: ReadTransaction, row: Selection, callerPurpose = purpose) {
    if (!row.deriver.startsWith(retentionDeriverPrefix(row.slot_type)) || row.value.kind !== 'value') return;
    const parsed = tryOr(() => parseManifest(row.manifest));
    if (!parsed) return;
    const manifest = { ...parsed, inputs: [...new Map(parsed.inputs.map((input: any) => [JSON.stringify(input), input])).values()] };
    if (
      manifest.purpose !== purpose ||
      (await revalidateManifest(tx, manifest)).kind !== 'valid' ||
      (callerPurpose !== purpose && (await revalidateManifest(tx, manifest, callerPurpose)).kind !== 'valid')
    )
      return;
    const value = row.value.value;
    const parent = 'forecastId' in value ? value.forecastId : row.id;
    return (await retentionHistoryValid(tx, derivationId(parent), 'observation' in value ? value.observation : undefined))
      ? manifest
      : undefined;
  }

  async function readSelection(tx: ReadTransaction, row: Selection, access: RadarAccess) {
    if (row.value.kind !== 'value') return;
    const manifest = await validRetentionManifest(tx, row, access.callerPurpose);
    if (!manifest) return;
    const actor = { purpose: access.callerPurpose, maySend: access.maySend };
    const facts: { input: FactInput; fact: FactSnapshot }[] = [];
    let forecast: { row: Selection; value: RetentionForecast } | undefined;
    for (const input of manifest.inputs) {
      if (
        input.kind === 'slot' &&
        row.slot_type === reconciliationType &&
        !forecast &&
        input.slotType === forecastType &&
        input.mode === 'following'
      ) {
        const [parent] = await currentSelections(tx, forecastType, input.derivationId);
        const selected = parent?.slot_key === input.slotKey ? await readSelection(tx, parent, access) : undefined;
        if (!selected || selected.row.value.kind !== 'value' || !('method' in selected.row.value.value)) return;
        forecast = { row: parent, value: selected.row.value.value };
        facts.push(...selected.facts);
        continue;
      }
      if (input.kind !== 'fact') return;
      const fact = await whenAvailable(() => guardAccess(tx, input, actor));
      if (!fact) return;
      facts.push({ input, fact });
    }
    const value = row.value.value;
    if (row.slot_type === forecastType && 'method' in value && value.input.target.activity === 'frozen-workbook-item')
      forecast = { row, value };
    if (!forecast || ('forecastId' in value && value.forecastId !== forecast.row.id)) return;
    const slot: RadarSlot = {
      kind: 'slot',
      slotType: row.slot_type,
      slotKey: row.slot_key,
      derivationId: derivationId(row.id),
      mode: 'following',
    };
    return { row, slot, facts, forecast };
  }

  type SelectionRead = NonNullable<Awaited<ReturnType<typeof readSelection>>>;
  const basisOf = (selected: SelectionRead): RetentionBasis => ({
    slot: selected.slot,
    facts: [...new Map(selected.facts.map(({ input }) => [`${input.id}:${input.rev}:${input.accessEpoch}:${input.mode}`, input])).values()],
  });
  const projectRetention = ({ row, facts, forecast }: SelectionRead) => {
    const href = `/api/retention/${row.slot_key}`;
    return projectRetentionRead(
      { id: row.id, key: row.slot_key, effectiveTick: row.effective_tick, value: row.value },
      { id: forecast.row.id, value: forecast.value },
      {
        papers: facts.filter(({ fact }) => fact.type === workbookPaperType || fact.type === retentionPaperType).map(({ fact }) => fact),
        submissions: facts
          .filter(({ fact }) => fact.type === workbookAttemptType || fact.type === posttestSubmissionType)
          .map(({ fact }) => fact),
      },
      href,
      (fact: any, itemId: any) => retentionEvidenceLink(fact, itemId, href),
    );
  };

  async function readRetentionBasis(tx: ReadTransaction, slot: RadarSlot, access: RadarAccess): Promise<RetentionBasis | undefined> {
    if (!isRadarRetentionSlot(slot.slotType) || slot.mode !== 'following') return;
    const [row] = await currentSelections(tx, slot.slotType, slot.derivationId);
    const selected = row?.slot_key === slot.slotKey ? await readSelection(tx, row, access) : undefined;
    return selected && projectRetention(selected) ? basisOf(selected) : undefined;
  }

  async function readMissedPosttest(tx: ReadTransaction, key: string, resultId?: string) {
    const [row] = await currentSelections(tx, reconciliationType, resultId, key);
    if (row?.value.kind !== 'value' || !('observation' in row.value.value)) return;
    const { status, observation, forecastId } = row.value.value;
    if (status !== 'missed' || observation.result !== 'incorrect' || observation.exposure.kind !== 'independent') return;
    const manifest = await validRetentionManifest(tx, row);
    const parent = manifest?.inputs.find(
      (i: any) => i.kind === 'slot' && i.slotType === forecastType && i.mode === 'following' && i.derivationId === forecastId,
    );
    if (
      parent?.kind !== 'slot' ||
      !manifest.inputs.some((i: any) => i.kind === 'fact' && i.id === observation.submission.id && i.rev === observation.submission.rev)
    )
      return;
    const [forecast] = await currentSelections(tx, forecastType, parent.derivationId, parent.slotKey);
    const estimate = forecast?.value.kind === 'value' && 'estimate' in forecast.value.value ? forecast.value.value.estimate : undefined;
    const predictedCorrect =
      estimate?.kind === 'categorical'
        ? estimate.expected === 'correct'
        : estimate?.kind === 'probabilistic'
          ? estimate.probability >= 0.5
          : false;
    if (!forecast || !predictedCorrect || !(await validRetentionManifest(tx, forecast))) return;
    return (await listFactsStatus(tx, [observation.submission.id], posttestSubmissionType)).some(e => e.retractedRev === null)
      ? derivationId(row.id)
      : undefined;
  }

  async function collectRetention(
    tx: ReadTransaction,
    type: string,
    access: RadarAccess,
    options: {
      limit?: number;
      horizon?: { from: string; through: string };
      verifyFact?: (fact: FactSnapshot) => Promise<boolean>;
      track?: (basis: RetentionBasis) => void;
    } = {},
  ) {
    const items: { view: NonNullable<ReturnType<typeof projectRetention>>; forecast: RetentionForecast; facts: SelectionRead['facts'] }[] =
      [];
    for (const row of await currentSelections(tx, type)) {
      if (options.limit !== undefined && items.length >= options.limit) break;
      const selected = await readSelection(tx, row, access);
      if (!selected) continue;
      const end = selected.forecast.value.input.window.through;
      if (
        (options.horizon && (end < options.horizon.from || end > options.horizon.through)) ||
        (options.verifyFact && !(await Promise.all(selected.facts.map(({ fact }) => options.verifyFact!(fact)))).every(Boolean))
      )
        continue;
      const view = projectRetention(selected);
      if (!view) continue;
      options.track?.(basisOf(selected));
      items.push({ view, forecast: selected.forecast.value, facts: selected.facts });
    }
    return items;
  }

  const collectBoth = async (tx: ReadTransaction, access: RadarAccess, options: Parameters<typeof collectRetention>[3] = {}) => ({
    forecasts: await collectRetention(tx, forecastType, access, options),
    reconciliations: await collectRetention(tx, reconciliationType, access, options),
  });
  async function readRetentionRadar(
    tx: ReadTransaction,
    access: RadarAccess,
    options: { track?: (basis: RetentionBasis) => void; horizon?: { from: string; through: string }; limitPerKind?: number } = {},
  ) {
    const both = await collectBoth(tx, access, { ...options, limit: options.limitPerKind ?? detailLimit });
    const [forecasts, reconciliations] = [both.forecasts.map(i => i.view), both.reconciliations.map(i => i.view)];
    return forecasts.length || reconciliations.length ? { state: 'available' as const, forecasts, reconciliations } : unknown;
  }
  const readAuthorizedRetention = (tx: ReadTransaction, access: RadarAccess, verifyFact?: (fact: FactSnapshot) => Promise<boolean>) =>
    collectBoth(tx, access, verifyFact ? { verifyFact } : {});

  async function readForgettingRisks(
    tx: ReadTransaction,
    maySend: ExternalSourceRecipient,
    options: {
      asOf: string;
      watermark: Tick;
      horizonHours: number;
      track: SourceTrack;
      trackRetention: (basis: RetentionBasis) => void;
    },
  ) {
    const { asOf, watermark, horizonHours } = options;
    const now = Date.parse(asOf);
    const end = now + horizonHours * 3_600_000;
    const inWindow = (await listSlotStates(tx, { slotTypes: [forecastType], order: 'changed_desc' })).filter(s => {
      const w = recordAt(s.scopeKeys, 'window');
      const start = w?.scheduledAt != null ? String(w.scheduledAt) : w?.requestedAt != null ? String(w.requestedAt) : '';
      return start <= asOf && (w?.through == null || String(w.through) > asOf);
    });
    const watermarkTick = BigInt(watermark);
    const derivs = await readSlotDerivations(tx, {
      slotTypes: [forecastType], slotKeys: inWindow.map(s => s.slotKey),
      deriverPrefix: retentionDeriverPrefix(forecastType), isShadow: false,
    });
    const validKeys = new Set(derivs.filter(d => d.effectiveTick !== null && BigInt(d.effectiveTick) <= watermarkTick).map(d => d.slotKey));
    const candidates = inWindow.filter(s => validKeys.has(s.slotKey)).slice(0, candidateLimit + 1);
    const risks = [];
    let classified = 0;
    for (const { slotKey: key } of candidates.slice(0, candidateLimit)) {
      const [row] = await currentSelections(tx, forecastType, undefined, key);
      const selected =
        row && BigInt(row.effective_tick) <= BigInt(watermark)
          ? await readSelection(tx, row, { callerPurpose: purpose, maySend })
          : undefined;
      if (!selected) continue;
      const { input } = selected.forecast.value;
      const crossing = classifyFrozenCrossing(selected.forecast.value, posttestOpensAt(input.window), row.effective_tick, now, end);
      const projected = crossing ? projectRetention(selected) : undefined;
      const { paper, condition } = input.target;
      const source = selected.facts.find(({ fact }) => fact.ref.id === paper.id && fact.ref.rev === paper.rev);
      if (!crossing || projected?.kind !== 'forecast' || !source) continue;
      const authorized = await whenAvailable(async () => {
        for (const { fact } of selected.facts) await checkExternalSourceFact(tx, fact, purpose, maySend);
        return true;
      });
      if (!authorized) continue;
      options.trackRetention(basisOf(selected));
      for (const { fact, input: factInput } of selected.facts) options.track(fact, factInput.mode);
      classified++;
      if (crossing.inHorizon) {
        risks.push({
          forecast_id: row.id,
          forecast_key: key,
          item_id: projected.itemId,
          condition,
          paper: { ...paper, title: workbookPaper(source.fact.value).title.slice(0, 100).toWellFormed() },
          crossing_at: crossing.at,
          forecast_as_of_at: crossing.asOf,
          forecast_effective_tick: row.effective_tick,
          method: projected.method,
        });
      }
    }
    return projectForgettingRisks(risks, classified, candidates.length, asOf, end, watermark);
  }

  async function readLearnerRadar(
    tx: ReadTransaction,
    args: Record<string, unknown>,
    maySend: ExternalSourceRecipient,
    track: SourceTrack,
    trackRetention?: (basis: RetentionBasis) => void,
  ) {
    const query = radarArguments(args, isSourceFactId);
    if (!query)
      return {
        view: { ok: false, code: 'invalid_args', message: 'horizon_hours 须为 1–168 的整数，scope 只接受 subject_id 或最多 8 个 kc_ids。' },
      };
    const prerequisites = {
      tool: 'search_workspace',
      args: { hops: 2, direction: 'inbound', edgeKinds: ['prereq_of'] },
      required: ['conceptId'],
    };
    if (query.scoped) {
      return {
        view: {
          retention: unknown,
          goal: unknown,
          tasks: unknown,
          inventory: unknown,
          in_flight_todos: unknown,
          prerequisites,
          unappliedFilters: ['scope'],
          reason: '当前保持结果、任务和库存没有可靠的学科或知识点归属。',
        },
      };
    }
    const retention = trackRetention
      ? await readRetentionRadar(
          tx,
          { callerPurpose: purpose, maySend },
          { track: trackRetention, ...(query.horizon ? { horizon: query.horizon } : {}) },
        )
      : unknown;
    const observed = new Map<string, FactSnapshot>();
    const overview = await readLearningOverview(tx, {
      callerPurpose: purpose,
      maySend: (_: unknown, fact: any) => maySend(fact),
      track: (fact: any) => observed.set(fact.ref.id, fact),
    });
    const projected = radarOverview(overview, detailLimit);
    for (const id of projected.witnessIds) {
      const fact = observed.get(id);
      if (fact) track(fact, 'following');
    }
    const inventory = await workspaceQuery(
      tx,
      { kind: 'paper' },
      {
        recipient: 'workspace',
        maySend: (fact: any) => fact.type === workbookPaperType && maySend(fact) && isStandaloneWorkbookPaper(fact.value),
        track,
      },
    );
    const todo = await readRadarTodo(tx, maySend);
    if (todo) track(todo.fact, 'following');
    return {
      view: {
        retention,
        prerequisites,
        ...projected.view,
        inventory: radarInventory(inventory && 'results' in inventory ? inventory.results : []),
        in_flight_todos: todo?.view ?? unknown,
      },
      todoBasis: todo?.basis,
    };
  }

  return {
    isRadarRetentionSlot,
    readRetentionBasis,
    readMissedPosttest,
    readRetentionRadar,
    readAuthorizedRetention,
    readForgettingRisks,
    readLearnerRadar,
  };
}
