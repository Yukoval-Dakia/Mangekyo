import directiveFact from '../facts/standing-directive.ts';

export const standingDirectiveType = directiveFact.type;
export const standingDirective = directiveFact.schema.parse;
export const manageStandingDirectiveCommand = 'companion.manageStandingDirective';

export type StandingDirective = ReturnType<typeof standingDirective>;
export type StandingDirectiveStatus = StandingDirective['status'];
export type StandingDirectiveMatch = StandingDirective['match'];

export function directiveMatchesEvent(directive: StandingDirective, event: { readonly kind: string; readonly summary: string }): boolean {
  if (directive.status !== 'active') return false;
  if (directive.match.kind === 'any_delta') return true;
  if (directive.match.kind === 'event_kinds') return directive.match.eventKinds.includes(event.kind);
  const haystack = `${event.kind}\n${event.summary}`.toLowerCase();
  return directive.match.keywords.some(keyword => haystack.includes(keyword));
}
