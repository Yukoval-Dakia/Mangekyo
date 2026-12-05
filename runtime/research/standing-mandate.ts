import type { Db, ReadTransaction } from '../../kernel/src/host-api.ts';
import type { FactId, Json } from '../../kernel/src/host-api.ts';
import { factId, stableId as kernelStableId } from '../../kernel/src/host-api.ts';
import {
  directiveMatchesEvent, manageStandingDirectiveCommand, parseStandingDirectiveInput, standingDirective, standingDirectiveType,
  type StandingDirective,
} from '../../modules/companion/standing-directive.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { clientRequest, requestError } from '../host-core/endpoint-kit.ts';
import { studioHost } from '../host-core/identity.ts';

export type StandingDirectiveRow = {
  readonly id: FactId;
  readonly rev: number;
  readonly directive: StandingDirective;
};

/** Load every non-cancelled standing directive for the learner (fact-table scan, no purpose filtering needed for storage-level reads). */
export async function listStandingDirectives(tx: ReadTransaction): Promise<StandingDirectiveRow[]> {
  const { rows } = await tx.query<{ id: string; current_rev: number; data: unknown }>(
    `SELECT f.id, f.current_rev, r.data FROM facts f
       JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
      WHERE f.learner_id = $1 AND f.type = $2 AND f.retracted_rev IS NULL
      ORDER BY f.created_tick ASC`,
    [tx.learner, standingDirectiveType],
  );
  const directives: StandingDirectiveRow[] = [];
  for (const row of rows) {
    try {
      const directive = standingDirective(row.data);
      if (directive.status !== 'cancelled') {
        directives.push({ id: factId(row.id), rev: Number(row.current_rev), directive });
      }
    } catch {
      // A malformed legacy revision never blocks the mandate surface.
    }
  }
  return directives;
}

export type MandateWakeEvent = {
  readonly kind: string;
  readonly summary: string;
  readonly factChanges?: readonly { readonly factType: string; readonly factId: string }[];
};

export type MatchedMandate = {
  readonly directiveId: FactId;
  readonly rev: number;
  readonly text: string;
  readonly matchKind: StandingDirective['match']['kind'];
};

/**
 * Deterministic pre-filter over active directives for one wake event.
 * The orchestrator skill arbitrates the final dispatch; this layer only decides
 * whether an external connector delta or internal learning event can wake it at all.
 */
export function matchStandingDirectives(directives: readonly StandingDirectiveRow[], event: MandateWakeEvent): MatchedMandate[] {
  const matched: MatchedMandate[] = [];
  for (const row of directives) {
    if (!directiveMatchesEvent(row.directive, event)) continue;
    matched.push({
      directiveId: row.id,
      rev: row.rev,
      text: row.directive.text,
      matchKind: row.directive.match.kind,
    });
  }
  return matched;
}

export { standingDirectiveType };

export function openStandingMandates(db: Db, companion: LoadedModule) {
  const host = studioHost(db);
  const command = host.boundHandler([companion], createStudioCommandHooks());
  return {
    read: () => host.snapshot(listStandingDirectives),
    write(input: Record<string, unknown>, deletionWatermark: string) {
      if (input.action === 'mark_fired') throw requestError(400, '不能直接写入触发回执。');
      const requestId = clientRequest(input.requestId);
      const id = input.action === 'create' ? kernelStableId('standing-directive', host.learner, requestId) : input.id;
      let parsed;
      try {
        parsed = parseStandingDirectiveInput({ ...input, id });
      } catch (error) {
        throw requestError(400, error instanceof Error ? error.message : '长期嘱托格式无效。');
      }
      return command({
        actor: 'learner', purpose: 'storage', type: manageStandingDirectiveCommand, requestId, deletionWatermark,
        input: parsed as Json,
      });
    },
  };
}
