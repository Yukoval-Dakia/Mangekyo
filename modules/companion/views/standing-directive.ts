import directiveFact from '../facts/standing-directive.ts';

export const standingDirectiveType = directiveFact.type;
export const standingDirective = directiveFact.schema.parse;
export const manageStandingDirectiveCommand = 'companion.manageStandingDirective';

export type StandingDirective = ReturnType<typeof standingDirective>;
export type StandingDirectiveStatus = StandingDirective['status'];
export type StandingDirectiveMatch = StandingDirective['match'];

export function directiveMatchesEvent(directive: StandingDirective, event: {
  readonly kind: string; readonly summary: string; readonly mistakes?: string;
}): boolean {
  if (directive.status !== 'active') return false;
  if (directive.match.kind === 'any_delta') return true;
  if (directive.match.kind === 'event_kinds') return directive.match.eventKinds.includes(event.kind);
  const { match } = directive;
  if (match.kind === 'exam_approaching') {
    const days = (Date.parse(match.examDate) - Date.parse(event.summary)) / 86_400_000;
    return event.kind === 'exam_approaching' && !directive.lastFiredAt && days > 0 && days <= 3;
  }
  if (match.kind !== 'keywords') {
    const allowed = match.kind === 'concept_mistake'
      ? event.kind === 'workbook.attempt' || event.kind === 'on_attempt_assessed'
      : event.kind === 'workbook.attempt';
    if (!allowed) return false;
    const source = match.kind === 'concept_mistake' ? event.mistakes : event.summary;
    return Boolean(source && (!match.domain || source.toLowerCase().includes(match.domain.toLowerCase())));
  }
  const haystack = `${event.kind}\n${event.summary}`.toLowerCase();
  return match.keywords.some(keyword => haystack.includes(keyword));
}
