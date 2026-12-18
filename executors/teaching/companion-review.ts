import type { AgentTurnMessage, AgentTurnState } from '@mangekyo/executor-agent-platform';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import { prepareDiagramRepair } from '@mangekyo/presentation-runtime/mkx';
import type { StudyAgentOptions } from './companion-tools.ts';
import { checkQuotations } from './recall-evidence.ts';
import { submissionAttribution } from './submission-attribution.ts';
import { teachingSkillSections } from './skill-content.ts';
import type { PreparedRecall } from './turn-witness.ts';

const companionText = teachingSkillSections('companion', 'review');

// All reviews share the turn's single nudge. Nothing here can mount a card,
// issue a second write, change a grade or grant access to another source.
export function createCompanionReview(
  options: StudyAgentOptions & { useMkx?: boolean; stopQuestions?: boolean; learnerMessages?: readonly string[] },
  rounds: number, clean: (text: string) => string,
) {
  let attribution: ReturnType<typeof submissionAttribution>;
  let excerpts: ReadonlyMap<string, readonly string[]> | undefined;
  let uses: PreparedRecall['uses'] = new Map();
  let titles: PreparedRecall['titles'] | undefined;
  const copied = (text: string) => [...uses.keys()].filter(id => uses.get(id) !== 'quote' &&
    excerpts?.get(id)?.some(s => Array.from(s.trim()).length >= 8 && text.includes(s.trim())));
  let verifyRevision: Set<string> | undefined;
  let diagram: ReturnType<typeof prepareDiagramRepair>;

  function prepare(
    state: AgentTurnState, messages: readonly AgentTurnMessage[], allowed: ReadonlySet<string>, packet?: PreparedRecall | void,
  ) {
    const visible = packet?.excerpts;
    uses = packet?.uses ?? new Map();
    titles = packet?.titles;
    attribution = undefined;
    excerpts = undefined;
    if (state.steeringMessageIndices?.length) {
      verifyRevision = undefined;
      return;
    }
    if (verifyRevision) {
      if (visible) excerpts = new Map([...visible].filter(([id]) => allowed.has(id)));
      return;
    }
    if (state.nudges || state.round + 1 >= rounds) return;
    if (options.validateLesson || !state.usedTools || !options.citationBasis ||
        (options.learningTools?.writes() ?? options.tools?.workspace?.writes())?.length) return;
    // Only inspect the window that survived compaction for this provider call.
    attribution = submissionAttribution(messages, allowed, options.citationBasis(), options.learnerMessages ?? []);
    if (visible?.size) excerpts = new Map([...visible].filter(([id]) => allowed.has(id)));
  }

  function correction(state: AgentTurnState) {
    if (state.steeringMessageIndices?.length || state.nudges || state.round + 1 >= rounds) return null;
    if (options.validateLesson) {
      try { options.validateLesson(state.lastText); } catch (error) {
        if (!(error instanceof TeachingError)) throw error;
        return '课堂协议校验未通过。重新输出完整 JSON，保留关键学习动作与依据，控制在八块内。';
      }
    }
    if (state.lastTruncated || !state.lastText.trim()) return null;
    if ((attribution || excerpts?.size) && state.lastText.length <= 4_000) {
      const message = clean(state.lastText);
      const missing = attribution?.(message) ?? [];
      const issues = excerpts && checkQuotations(message, excerpts, titles);
      const verbatim = copied(message);
      const corrections: string[] = [];
      const marker = (id: string) => '[[cite:' + id + ']]';
      if (missing.length) corrections.push(companionText('check-sources'), ...missing.map(marker));
      if (issues && (issues.inaccurate.size || issues.separated.size || verbatim.length)) {
        verifyRevision = new Set([...issues.inaccurate, ...issues.separated, ...verbatim]);
        for (const [instruction, ids] of Map.groupBy(verifyRevision, id => {
          if (uses.get(id) === 'paraphrase') return 'paraphrase';
          if (uses.get(id) === 'apply') return 'apply';
          if (uses.get(id) === 'quote') return 'literal';
          return issues.inaccurate.has(id) ? 'check-quotes' : 'place-quotes';
        })) corrections.push(companionText(instruction), ...ids.map(marker));
      }
      if (corrections.length) return corrections.join('\n');
    }
    if (!options.useMkx || options.stopQuestions || state.round !== 0 || state.usedTools) return null;
    diagram = prepareDiagramRepair(clean(state.lastText).trim());
    return diagram ? diagram.error + '\n' + companionText('diagram-repair') : null;
  }

  return {
    prepare,
    get tentative() { return Boolean(verifyRevision || attribution || excerpts?.size); },
    publish(message: string) {
      const repeated = copied(message);
      if (repeated.length) return companionText(repeated.some(id => uses.get(id) === 'apply')
        ? 'apply-withheld' : 'paraphrase-withheld');
      if (!verifyRevision) return message;
      // Never deliver a second fabricated direct quotation. Retain no
      // prior raw text if the evidence fell out of the current window.
      if (!excerpts || [...verifyRevision].some(id => !excerpts?.has(id)) ||
          checkQuotations(message, excerpts, titles).inaccurate.size) return companionText('quote-withheld');
      return message;
    },
    get diagram() { return diagram; },
    request(state: AgentTurnState) {
      const nudge = correction(state);
      if (nudge) state.toolsEnabled = false;
      return nudge;
    },
  };
}
