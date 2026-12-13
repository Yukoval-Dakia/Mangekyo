import type { FactSnapshot } from '@mangekyo/kernel/host-api';
import { classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { organizerNoteType } from '@mangekyo/module-activity/views/organizer-note';
import { studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { workbookAttemptType, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { claimType } from '@mangekyo/module-companion/views/claim';
import { memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { mistakeCrystalType } from '@mangekyo/module-companion/views/mistake-crystal-def';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { playbookType } from '@mangekyo/module-learner/views/playbook';
import { studyMarkType } from '@mangekyo/module-learner/views/study-mark-values';
import { learnerPreferenceType } from '@mangekyo/module-learner/views/understanding';
import { vocabCueType } from '@mangekyo/module-learner/views/vocab-cue-values';
import goal from '@mangekyo/module-plan/facts/goal';
import task from '@mangekyo/module-plan/facts/organizer-task';
import { planRuleType } from '@mangekyo/module-plan/views/rules';
import { rec } from '@mangekyo/module-learner/views/mastery';
import { ulidExact } from '../core/identity.ts';

type BusAsset = {
  readonly types: readonly string[];
  readonly kind: string;
  readonly variant?: string;
  readonly defaultQuery?: true;
  readonly hidden?: true;
  readonly fields?: readonly string[];
  readonly href?: (id: string, value: Record<string, unknown>) => string;
};

const materialHref = (id: string) => `/materials/saved/${id}`;
const noteHref = (id: string) => `/materials/records/${id}`;
const memoryHref = () => '/me/memory';
const todayHref = () => '/today';
const encodedId = (id: unknown) => typeof id === 'string' && ulidExact.test(id) ? encodeURIComponent(id) : undefined;

// The first type is canonical for selection; each listed type remains a valid stored fact and witness.
const ASSETS_BY_OWNER = {
  capture: [
    {
      types: ['capture.intakeDocument', intakeFactType], kind: 'intake', fields: ['title', 'materialId'],
      href: (id, value) => materialHref(encodedId(value.materialId) ?? id),
    },
    { types: [captureSourceType], kind: 'source', fields: ['kind', 'title', 'occurredAt'], href: materialHref },
  ],
  content: [
    { types: ['content.textMaterial', materialType], kind: 'material', defaultQuery: true, href: materialHref },
    {
      types: [textbookPageType], kind: 'textbook', defaultQuery: true,
      href: id => `/textbooks/page#textbook=${id}`,
    },
    { types: [assetType], variant: 'textbook', kind: 'textbook', hidden: true },
    { types: [assetType], variant: 'capture', kind: 'material', defaultQuery: true, href: materialHref },
    { types: [assetType], variant: 'question', kind: 'question', defaultQuery: true },
    { types: [assetType], kind: 'concept', defaultQuery: true },
    { types: ['content.organizerNote', organizerNoteType], kind: 'note', fields: ['title', 'markdown'], href: noteHref },
  ],
  activity: [
    { types: [workspaceEntryType], variant: 'question', kind: 'question', defaultQuery: true },
    { types: [workspaceEntryType], kind: 'note', defaultQuery: true, href: noteHref },
    { types: [classroomType], kind: 'classroom', defaultQuery: true, href: id => `/classroom/${id}` },
    { types: [workbookPaperType], kind: 'paper', defaultQuery: true, href: id => `/papers/${id}` },
    { types: [workbookAttemptType], kind: 'attempt', href: noteHref },
    {
      types: [studyTurnType], kind: 'turn', fields: ['question', 'topic', 'caseId', 'submittedAtMs', 'status'],
      href(id, value) {
        const session = encodedId(value.sessionId);
        return session ? `/companion?session=${session}` : noteHref(id);
      },
    },
  ],
  learner: [
    { types: [playbookType], kind: 'playbook', fields: ['action_how', 'strategy_steps', 'status'], href: memoryHref },
    { types: [learnerPreferenceType], kind: 'preference', fields: ['text', 'tags', 'scope'], href: memoryHref },
    { types: [studyMarkType], kind: 'studyMark', fields: ['head', 'language', 'region'], href: memoryHref },
    { types: [vocabCueType], kind: 'vocabCue', fields: ['word', 'state'], href: memoryHref },
  ],
  plan: [
    { types: ['plan.goal', goal.type], kind: 'goal', fields: ['text', 'title', 'status', 'deadline'], href: todayHref },
    { types: [planRuleType], kind: 'rule', fields: ['kind', 'title', 'text', 'subject', 'subjectLabel', 'date', 'scope'], href: todayHref },
    { types: ['plan.organizerTask', task.type], kind: 'task', fields: ['title', 'date', 'done'], href: todayHref },
  ],
  companion: [
    { types: [claimType], kind: 'claim', fields: ['text', 'category', 'status'], href: memoryHref },
    { types: [memoryAssertionType], kind: 'memoryAssertion', fields: ['text', 'category', 'cognitive_state'], href: memoryHref },
    { types: [mistakeCrystalType], kind: 'mistake', defaultQuery: true, href: id => `/review?focus=${id}` },
  ],
} as const satisfies Record<string, readonly BusAsset[]>;

export type BusSurfaceKind = 'action' | (typeof ASSETS_BY_OWNER)[keyof typeof ASSETS_BY_OWNER][number]['kind'];
type RegisteredBusAsset = BusAsset & { readonly kind: Exclude<BusSurfaceKind, 'action'> };
const assets: readonly RegisteredBusAsset[] = Object.values(ASSETS_BY_OWNER).flat();
const byType = new Map<string, RegisteredBusAsset[]>();
for (const asset of assets) {
  for (const type of asset.types) {
    const variants = byType.get(type) ?? [];
    variants.push(asset);
    byType.set(type, variants);
  }
}

export const validBusSelector = (selector: string) =>
  selector === 'action' || byType.has(selector) || assets.some(asset => asset.kind === selector);

export const matchesBusSelector = (asset: BusAsset, selectors: ReadonlySet<string> | null) =>
  !asset.hidden && (selectors ? selectors.has(asset.kind) || asset.types.some(type => selectors.has(type)) : asset.defaultQuery);

export const busAssetTypes = (selectors: ReadonlySet<string> | null) =>
  [...new Set(assets.filter(asset => matchesBusSelector(asset, selectors)).flatMap(asset => asset.types))];

export function busAssetFor(fact: FactSnapshot) {
  const variants = byType.get(fact.type);
  const kind = rec(fact.value).kind;
  return variants?.find(asset => asset.variant === kind) ?? variants?.find(asset => asset.variant === undefined);
}
