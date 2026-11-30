import {
  factId,
  listRevisionProvenance,
  readAvailable,
  readFactOrigin,
  readSlotStatus,
  type FactId,
  type FactSnapshot,
  type FactReadOptions,
  type Json,
  type JsonObject,
  type ReadTransaction,
  type Tick,
} from '@mangekyo/kernel';
import type { StudioMemoryScope } from '@mangekyo/module-activity/facts/current-object';
import { parseStoredClaim } from './memory-overview.ts';
import { claimRecallValue, recallClaimEvidence, workbookRecallValue } from './belief.ts';
import { memoryAssertion, memoryAssertionType, type MemoryLink } from './memory-assertion.ts';
import { buildHypothesisRecallValue, buildUnderstandingRecallSpec, matchesMemoryAssertionScope, resolveClaimRecallRegion } from './memory-slice.ts';
import { recallPacket, recallRegions, type MemoryIntent, type MemoryRegion, type RecallItem, type RecallRegions, type RegionPage, type SentWitness } from './recall-packet.ts';
import { extractedUnderstanding, isExtractedUnderstanding, understandingProjection, type ActivityCitation } from './understanding.ts';

export type GatewayWitness = {
  readonly id: string;
  readonly rev: number;
  readonly epoch: string;
  readonly type: string;
  readonly mode?: 'pinned' | 'following';
};

export type CollectRecallPorts = {
  readonly purpose: string;
  readonly slotType: string;
  readonly learnerPreferenceType: string;
  readonly workbookAttemptType: string;
  readonly isSourceFactId: (value: unknown) => value is string;
  readonly parseWorkbookAttempt: (value: unknown) => { submittedAt: string; gradingVersion: string };
  readonly answerSlotRef: (fact: FactSnapshot, itemId: string) => unknown;
  readonly textSlice: (text: string, start: number, length: number) => { content: string };
  readonly makeReader: (tx: ReadTransaction) => { fact(id: FactId, options: FactReadOptions): Promise<FactSnapshot> };
  readonly toWitness: (fact: FactSnapshot) => GatewayWitness;
  readonly maySend: (fact: FactSnapshot) => boolean;
  readonly readOverview: (tx: ReadTransaction) => Promise<{
    witnesses: readonly { id: string; rev: number; accessEpoch: string; type: string }[];
    goal: { state: string; witness?: { id: string }; text?: string | null };
    tasks: { items?: readonly { id: string }[] } | Record<string, unknown>;
  }>;
  readonly readLearnerSignals: (tx: ReadTransaction, focusIds: readonly string[]) => Promise<{
    snapshots: ReadonlyMap<string, FactSnapshot>;
    signals: readonly ({ witnessFactIds: readonly string[] } & JsonObject)[];
  }>;
  readonly currentClaims: (tx: ReadTransaction, options: { ownTurn?: string; management?: boolean; query?: string; beliefTools?: boolean; type?: string }) => Promise<readonly { id: string; tick: Tick }[]>;
  readonly readClaimValue: (value: unknown) => ReturnType<typeof parseStoredClaim>;
  readonly openClaimEvidence: (tx: ReadTransaction, evidence: NonNullable<ReturnType<typeof recallClaimEvidence>['evidence']>, excerpt: string, start: number, legacy: boolean) => Promise<FactSnapshot | undefined>;
  readonly openObjectiveCitations: (tx: ReadTransaction, refs: readonly ActivityCitation[]) => Promise<readonly ({ fact: FactSnapshot } & Parameters<typeof buildHypothesisRecallValue>[2][number])[]>;
  readonly openHypothesisObject: (tx: ReadTransaction, data: ReturnType<typeof extractedUnderstanding>) => Promise<GatewayWitness[] | undefined>;
  readonly openUnderstandingCitations: (tx: ReadTransaction, refs: readonly ActivityCitation[]) => Promise<readonly ({ basis: readonly GatewayWitness[] } & Parameters<typeof buildUnderstandingRecallSpec>[2][number])[]>;
  readonly resolveSource: (tx: ReadTransaction, ref: unknown, mode?: 'following' | 'pinned', track?: (fact: FactSnapshot) => void) => Promise<{
    content?: unknown;
    kind?: string;
    tags?: readonly string[];
    sourceRef?: Json;
    title?: string;
  } | undefined>;
};

export async function collectMemoryGatewayRecall(
  tx: ReadTransaction,
  scope: StudioMemoryScope,
  at: string,
  requested: readonly MemoryRegion[],
  options: { ownTurn?: string; management?: boolean; query?: string; beliefTools?: boolean },
  ports: CollectRecallPorts,
) {
  const results: RecallRegions<GatewayWitness> = new Map();
  const add = (region: MemoryRegion, entry: RecallItem<GatewayWitness>) => {
    const list = results.get(region) ?? [];
    list.push(entry);
    results.set(region, list);
  };
  const read = ports.makeReader(tx);
  const open = (id: string) => readAvailable(() => read.fact(factId(id), { mode: 'following' }));
  const witness = ports.toWitness;

  if (requested.includes('goal') || requested.includes('scheduled_tasks')) {
    const overview = await ports.readOverview(tx);
    const known = new Map(
      overview.witnesses.map(w => [w.id, { id: w.id, rev: w.rev, epoch: w.accessEpoch, type: w.type, mode: 'following' as const }]),
    );
    if (requested.includes('goal') && overview.goal.state === 'set' && overview.goal.text != null && overview.goal.witness) {
      add('goal', {
        value: { id: overview.goal.witness.id, text: ports.textSlice(overview.goal.text, 0, 1200).content },
        sent: [known.get(overview.goal.witness.id)!],
      });
    }
    if (requested.includes('scheduled_tasks') && Array.isArray((overview.tasks as { items?: unknown }).items)) {
      for (const item of (overview.tasks as { items: readonly { id: string }[] }).items) {
        add('scheduled_tasks', { value: item, sent: [known.get(item.id)!] });
      }
    }
  }

  if (requested.includes('learner_model')) {
    const focusIds = [
      scope.attempt?.id,
      ...scope.links.map(l => l.id),
      ports.isSourceFactId(scope.preference.context) ? scope.preference.context : undefined,
    ].filter((id): id is string => Boolean(id));
    const { snapshots, signals } = await ports.readLearnerSignals(tx, focusIds);
    for (const { witnessFactIds, ...signal } of signals) {
      if (witnessFactIds.length && witnessFactIds.every(id => snapshots.has(id))) {
        add('learner_model', { value: signal, sent: witnessFactIds.map(id => witness(snapshots.get(id)!)) });
      }
    }
  }

  const wantsMemory = requested.includes('memory');
  const wantsPreferences = requested.includes('preferences');
  const wantsCourse = requested.includes('course_knowledge');
  const wantsAnswer = requested.includes('current_answer');

  if (requested.includes('experience') && ports.isSourceFactId(scope.experienceTurn)) {
    const turn = await open(scope.experienceTurn);
    if (turn?.type === 'activity.studyTurn') {
      const status = (await readSlotStatus(tx, ports.slotType, turn.ref.id))?.lastError?.status;
      if (status === 'failed' || status === 'unknown') {
        add('experience', { value: { turn: turn.ref.id, outcome: status }, sent: [witness(turn)] });
      }
    }
  }

  if (requested.includes('claims') || wantsPreferences) {
    for (const row of await ports.currentClaims(tx, options)) {
      const fact = await open(row.id);
      const claim = fact && ports.readClaimValue(fact.value);
      if (!fact || !claim) continue;
      const { evidence, excerpt, start } = recallClaimEvidence(claim);
      const legacy = claim.version === 0;
      const source = evidence && excerpt ? await ports.openClaimEvidence(tx, evidence, excerpt, start, legacy) : undefined;
      const region = source && ports.maySend(source) ? resolveClaimRecallRegion(claim, !!options.management, at, requested) : undefined;
      if (!source || !region) continue;
      const scopeBasis: GatewayWitness[] = [];
      if (!legacy && claim.scope.kind === 'object') {
        if (!options.management && claim.scope.object !== scope.preference.context) continue;
        for (const ref of claim.scope.basis) {
          const object = await open(ref.id);
          if (object && object.ref.rev === ref.rev && object.accessEpoch === ref.accessEpoch) scopeBasis.push(witness(object));
        }
        if (scopeBasis.length !== claim.scope.basis.length) continue;
      }
      add(region, {
        value: claimRecallValue(fact, claim, row.tick, excerpt!, !!options.beliefTools),
        sent: [
          witness(fact),
          { ...witness(source), rev: evidence!.rev, epoch: evidence!.accessEpoch, fragment: { field: 'answer', start, end: start + excerpt!.length } },
        ],
        basis: scopeBasis,
        ...(!legacy && claim.valid_until ? { expiresAt: claim.valid_until } : {}),
      });
    }
  }

  if (options.management && options.beliefTools) {
    for (const { id } of await ports.currentClaims(tx, { ...options, type: memoryAssertionType })) {
      const fact = await open(id);
      if (!fact) continue;
      const data = extractedUnderstanding(fact.value);
      const sources = await ports.openObjectiveCitations(tx, data.evidence_refs);
      const objectBasis = sources.length === data.evidence_refs.length ? await ports.openHypothesisObject(tx, data) : undefined;
      if (objectBasis) {
        add('claims', {
          value: buildHypothesisRecallValue(fact, data, sources, ports.purpose),
          sent: [witness(fact), ...sources.map(s => witness(s.fact))],
          basis: objectBasis,
        });
      }
    }
  }

  if (wantsMemory || wantsPreferences || requested.includes('verified_playbooks')) {
    const { rows } = await tx.query<{ id: string }>(
      `SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND f.purpose && ARRAY['teaching','all']
         AND r.data->>'version'='2' AND NOT (r.data ? 'belief') AND (r.data->'scope'->>'kind'='general' OR r.data->'scope'->>'object'=$3)
       ORDER BY f.changed_tick DESC,f.id LIMIT 24`,
      [tx.learner, memoryAssertionType, scope.preference.context ?? null],
    );
    for (const { id } of rows) {
      const fact = await open(id);
      const value = fact && extractedUnderstanding(fact.value);
      if (!fact || !value || (value.ttl && value.ttl <= at)) continue;
      const sources = await ports.openUnderstandingCitations(tx, value.evidence_refs);
      const spec = sources.length === value.evidence_refs.length ? buildUnderstandingRecallSpec(fact, value, sources, requested) : null;
      if (spec) {
        add(spec.region, {
          value: spec.value,
          sent: [witness(fact), ...sources.map(s => s.basis[0]!)],
          basis: sources.flatMap(s => s.basis.slice(1)),
          ...(value.ttl ? { expiresAt: value.ttl } : {}),
        });
      }
    }
  }

  if (!wantsMemory && !wantsPreferences && !wantsCourse && !wantsAnswer) return results;

  async function openAnswer(source: { id: string; itemId: string }) {
    const fact = await open(source.id);
    if (fact?.type !== ports.workbookAttemptType) return undefined;
    const { submittedAt, gradingVersion } = ports.parseWorkbookAttempt(fact.value);
    const ref = ports.answerSlotRef(fact, source.itemId);
    const projection = await ports.resolveSource(tx, ref, 'following');
    if (!projection || projection.content === null || projection.content === '' || projection.content === undefined) return undefined;
    const content = typeof projection.content === 'string' ? ports.textSlice(projection.content, 0, 600).content : projection.content;
    const sourceWitness: SentWitness<GatewayWitness> = {
      ...witness(fact),
      fragment: { itemId: source.itemId, slotId: 'answer', ...(typeof content === 'string' ? { end: content.length } : {}) },
    };
    return { fact, ref: String(ref), content: content as string | number, submittedAt, gradingVersion: gradingVersion ?? 1, witness: sourceWitness };
  }

  const matched = new Map<string, { link: MemoryLink; basis: GatewayWitness[] }>();
  const current = scope.attempt && (wantsAnswer || wantsMemory) ? await openAnswer(scope.attempt) : undefined;
  if (current && wantsAnswer) {
    const origin = await readFactOrigin(tx, current.fact.ref.id);
    if (origin?.author === 'learner') {
      add('current_answer', {
        value: { sourceRef: current.ref, content: current.content, occurredAt: current.submittedAt, recordedAt: null, recordedTick: origin.tick, help: 'unknown' },
        sent: [current.witness],
      });
    }
  }
  if (current && wantsMemory) {
    matched.set(`source:${current.fact.ref.id}`, { link: { kind: 'source', id: current.fact.ref.id }, basis: [current.witness] });
  }
  for (const link of wantsMemory || wantsCourse ? scope.links : []) {
    if (matched.has(`${link.kind}:${link.id}`)) continue;
    const basis: GatewayWitness[] = [];
    const source = await ports.resolveSource(tx, link.id, undefined, f => basis.push(witness(f)));
    if (!source || (link.kind === 'concept' && source.kind !== 'concept') || (link.kind === 'family' && !source.tags?.includes('question-family'))) continue;
    matched.set(`${link.kind}:${link.id}`, { link, basis });
    if (wantsCourse && link.kind === 'concept' && typeof source.content === 'string') {
      const root = basis.find(item => item.id === link.id);
      if (root) {
        add('course_knowledge', {
          value: { ...(source.sourceRef === undefined ? {} : { sourceRef: source.sourceRef }), ...(source.title === undefined ? {} : { title: source.title }), content: ports.textSlice(source.content, 0, 600).content },
          sent: [root],
          basis,
        });
      }
    }
  }
  if (!wantsMemory && !wantsPreferences) return results;

  const { rows } = await tx.query<{ id: string; type: string }>(
    `SELECT id,type FROM (SELECT f.id,f.type,f.changed_tick,
       row_number() OVER (PARTITION BY f.type ORDER BY f.changed_tick DESC,f.id) AS position
     FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.retracted_rev IS NULL AND 'teaching'=ANY(f.purpose) AND 'teaching'=ANY(r.purpose)
       AND ((f.type=$2 AND $4::jsonb @> (r.data->'scope')) OR (f.type=$3 AND r.data->'scope'->>'subject'=$4::jsonb->>'subject'
         AND (r.data->'scope'->>'activity' IS NULL OR r.data->'scope'->>'activity'=$4::jsonb->>'activity')
         AND EXISTS (SELECT 1 FROM jsonb_array_elements($5::jsonb) AS matched(link) WHERE r.data->'links' @> jsonb_build_array(matched.link))))
     ) eligible WHERE position<=24 ORDER BY changed_tick DESC,id`,
    [
      tx.learner,
      wantsPreferences ? ports.learnerPreferenceType : null,
      wantsMemory ? memoryAssertionType : null,
      JSON.stringify(scope.preference),
      JSON.stringify([...matched.values()].map(({ link }) => link)),
    ],
  );
  for (const { id, type } of rows) {
    const fact = await open(id);
    if (!fact) continue;
    if (type === ports.learnerPreferenceType) {
      const { text, scope: s, kind, ttl, sticky, evidence_refs } = understandingProjection(fact)!;
      if (text !== null) {
        add('preferences', {
          value: { id, rev: fact.ref.rev, text: ports.textSlice(text, 0, 600).content, scope: s, kind, ttl, sticky, evidence_refs },
          sent: [witness(fact)],
        });
      }
      continue;
    }
    if (isExtractedUnderstanding(fact.value)) continue;
    const memory = memoryAssertion(fact.value);
    const link = matchesMemoryAssertionScope(memory, at, scope.preference.context, scope.conditions)
      ? memory.links.map(l => matched.get(`${l.kind}:${l.id}`)).find(Boolean)
      : undefined;
    if (!link) continue;
    const opened = await Promise.all(memory.evidence.map(item => openAnswer(item)));
    if (!opened.every((item, i) => item && item.fact.ref.rev === memory.evidence[i]?.rev && item.fact.accessEpoch === memory.evidence[i]?.accessEpoch)) {
      continue;
    }
    const originals = opened.filter((item): item is NonNullable<typeof item> => item !== undefined);
    const provenance = (await listRevisionProvenance(tx, originals.map(item => ({ id: item.fact.ref.id, rev: item.fact.ref.rev } as { id: FactId; rev: FactSnapshot['ref']['rev'] })))).map(row => ({
      fact_id: row.id,
      author: row.author,
      tick: row.tick,
    }));
    const value = workbookRecallValue(fact, memory, originals as never, provenance);
    if (value) {
      add('memory', {
        value,
        sent: [witness(fact), ...originals.map(item => item.witness)],
        basis: link.basis,
        ...(memory.scope.validUntil ? { expiresAt: memory.scope.validUntil } : {}),
      });
    }
  }
  return results;
}

export { recallPacket, recallRegions, type MemoryIntent, type RegionPage };
