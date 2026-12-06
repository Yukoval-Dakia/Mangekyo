import {
  createAuthorizedFactReader, factId, stableId as kernelStableId, readAvailable,
  type Db, type FactId, type Json, type ReadTransaction,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import {
  directiveMatchesEvent, manageStandingDirectiveCommand, parseStandingDirectiveInput,
  standingDirective, standingDirectiveType, type StandingDirective,
} from '../../modules/companion/standing-directive.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import type { ExternalSourceRecipient } from '../host-core/context.ts';
import { clientRequest, requestError } from '../host-core/endpoint-kit.ts';
import { studioHost } from '../host-core/identity.ts';
import { parseLiveFacts } from './research-shared.ts';

export { standingDirectiveType };
export type StandingDirectiveRow = { readonly id: FactId; readonly rev: number; readonly directive: StandingDirective };
export type MandateWakeEvent = { readonly kind: string; readonly summary: string; readonly factChanges?: readonly { readonly factType: string; readonly factId: string }[] };
export type MatchedMandate = { readonly directiveId: FactId; readonly rev: number; readonly text: string; readonly matchKind: StandingDirective['match']['kind'] };

export const listStandingDirectives = async (tx: ReadTransaction): Promise<StandingDirectiveRow[]> =>
  (await parseLiveFacts(tx, { types: [standingDirectiveType], order: 'created_desc' }, standingDirective, { reverse: true }))
    .filter(r => r.parsed.status !== 'cancelled').map(({ id, rev, parsed: directive }) => ({ id, rev, directive }));

export const matchStandingDirectives = (directives: readonly StandingDirectiveRow[], event: MandateWakeEvent): MatchedMandate[] =>
  directives.filter(row => directiveMatchesEvent(row.directive, event))
    .map(row => ({ directiveId: row.id, rev: row.rev, text: row.directive.text, matchKind: row.directive.match.kind }));

export async function readActiveMandate(tx: ReadTransaction, purpose: string, id: string, rev: number | undefined, maySend: ExternalSourceRecipient = () => true) {
  const fact = await readAvailable(() => createAuthorizedFactReader(tx, purpose, maySend).fact(factId(id), { mode: 'following' }));
  return fact?.type === standingDirectiveType && fact.ref.rev === rev && standingDirective(fact.value).status === 'active' ? fact : undefined;
}

export function openStandingMandates(db: Db, companion: LoadedModule) {
  const host = studioHost(db);
  const command = host.boundHandler([companion], createStudioCommandHooks());
  return {
    read: () => host.snapshot(listStandingDirectives),
    write(input: Record<string, unknown>, deletionWatermark: string) {
      if (input.action === 'mark_fired') throw requestError(400, '不能直接写入触发回执。');
      const requestId = clientRequest(input.requestId);
      const id = input.action === 'create' ? kernelStableId('standing-directive', host.learner, requestId) : input.id;
      let parsed: Json;
      try {
        parsed = parseStandingDirectiveInput({ ...input, id }) as Json;
      } catch (error) {
        throw requestError(400, error instanceof Error ? error.message : '长期嘱托格式无效。');
      }
      return command({ actor: 'learner', purpose: 'storage', type: manageStandingDirectiveCommand, requestId, deletionWatermark, input: parsed });
    },
  };
}
