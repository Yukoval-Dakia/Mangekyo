import { expect } from 'vitest';
import { CITE_TO_COMPANION_EVENT, type CompanionCitationPayload } from '../AppShell';
import {
  clearPendingCompanionDraft, consumePendingCompanionDraft, OPEN_DESK_LENS_EVENT, type OpenDeskLensDetail,
} from '../desk-lens-events';

export function captureCompanion() {
  clearPendingCompanionDraft();
  const cited: CompanionCitationPayload[] = [];
  const opened: OpenDeskLensDetail[] = [];
  const onCite = (e: Event) => cited.push((e as CustomEvent<CompanionCitationPayload>).detail);
  const onOpen = (e: Event) => opened.push((e as CustomEvent<OpenDeskLensDetail>).detail);
  window.addEventListener(CITE_TO_COMPANION_EVENT, onCite);
  window.addEventListener(OPEN_DESK_LENS_EVENT, onOpen);
  return {
    expectHandoff(topic: string | RegExp, ...excerpts: string[]) {
      const draft = consumePendingCompanionDraft();
      expect(opened.map(e => e.slot)).toEqual(['companion']);
      expect(cited).toHaveLength(1);
      const citation = cited[0]!;
      const expected = typeof topic === 'string' ? topic : expect.stringMatching(topic);
      expect(draft?.topic).toEqual(expected);
      expect(citation.topic).toEqual(expected);
      for (const text of excerpts) expect(citation.text).toContain(text);
      opened.length = 0;
      cited.length = 0;
      return { draft, citation, text: draft?.draft };
    },
    dispose() {
      window.removeEventListener(CITE_TO_COMPANION_EVENT, onCite);
      window.removeEventListener(OPEN_DESK_LENS_EVENT, onOpen);
      clearPendingCompanionDraft();
    },
  };
}
