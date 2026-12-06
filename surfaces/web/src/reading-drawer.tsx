import { useCallback, useState, type ReactNode } from 'react';
import type { WorkbookSourceQuestionRef } from '../../../modules/activity/views/workbook-values';
import { Icon } from './icons';
import { useResource, ReadState } from './workspace';
import { capsuleLabel, PaperReadingCapsule, type ReadingContextEntry } from './paper-reading-capsule';
import { CalcBindingStrip, useQuestionPresentation, type CalcArtifactBinding, type CalcBindingsFreezeVerification } from './workbook-presentation';
import { Button, Chip, SideSheet } from './ui';
import './reading-drawer.css';

type ReadingItem = { id: string; label: string; content: ReactNode | ((unavailable: () => void) => ReactNode) };

function SourcePreview({ source }: { source: WorkbookSourceQuestionRef }) {
  const ref = { v: 1, fact: { ...source, type: 'activity.workspaceEntry' }, anchor: { kind: 'question', itemId: 'question' } };
  const params = new URLSearchParams({ view: 'preview', ref: JSON.stringify(ref) });
  const data = useResource<{ content: string | null }>('/workspace/access/records/' + encodeURIComponent(source.id) + '?' + params);
  return <><ReadState resource={data} />{data.data && !data.error && <p>{data.data.content ?? '当前没有可预览的题面。'}</p>}</>;
}

export function ReadingDrawer({ items }: { items: ReadingItem[] }) {
  const [selected, setSelected] = useState<string | null>(null);
  const [hidden, setHidden] = useState<string[]>([]);
  const unavailable = useCallback(() => {
    if (selected) setHidden(ids => (ids.includes(selected) ? ids : [...ids, selected]));
    setSelected(null);
  }, [selected]);
  const available = items.filter(entry => !hidden.includes(entry.id));
  const item = available.find(entry => entry.id === selected) ?? null;
  const overflow = available.slice(3).filter(entry => entry !== item);
  if (!available.length) return null;

  return (
    <>
      <div className="reading-capsules" role="group" aria-label="本题参考">
        {available.slice(0, 3).map(entry => (
          <Chip key={entry.id} selected={selected === entry.id} onClick={() => setSelected(entry.id)} icon={<Icon name="chevron" />}>
            {entry.label}
          </Chip>
        ))}
      </div>
      <SideSheet open={Boolean(item)} onClose={() => setSelected(null)} title={item?.label ?? ''} mobileMode="bottom-sheet">
        {item && <div className="reading-content">{typeof item.content === 'function' ? item.content(unavailable) : item.content}</div>}
        {overflow.length > 0 && (
          <div className="reading-overflow" role="group" aria-label="其他本题参考">
            {overflow.map(entry => <Button key={entry.id} variant="text" size="sm" onClick={() => setSelected(entry.id)}>{entry.label}</Button>)}
          </div>
        )}
      </SideSheet>
    </>
  );
}

export function QuestionContext({
  itemId, readingContext, source, previous, historical = false, referencesAllowed = true, calcBindings, calcVerification,
}: {
  itemId: string; readingContext?: ReadingContextEntry[] | undefined; historical?: boolean; referencesAllowed?: boolean;
  source?: WorkbookSourceQuestionRef | undefined; previous?: ReactNode;
  calcBindings?: readonly CalcArtifactBinding[] | undefined; calcVerification?: CalcBindingsFreezeVerification | undefined;
}) {
  const presentation = useQuestionPresentation(itemId);
  const items: ReadingItem[] = [];
  if (presentation && historical === Boolean(presentation.attempt)) {
    const initial = readingContext ?? [];
    const entries = [...(presentation.confirmed ?? initial)];
    const pos = (entry: ReadingContextEntry) => {
      const idx = initial.findIndex(card => card?.kind === entry?.kind && card?.ref === entry?.ref);
      return idx < 0 ? initial.length : idx;
    };
    entries.sort((l, r) => pos(l) - pos(r));
    for (const entry of entries) {
      const label = entry && capsuleLabel(entry.kind);
      if (!label || typeof entry.ref !== 'string' || !entry.ref.trim() || entries.filter(o => o?.kind === entry.kind).length !== 1) continue;
      items.push({
        id: JSON.stringify([entry.kind, entry.ref]),
        label,
        content: unavailable => <PaperReadingCapsule presentation={presentation} itemId={itemId} entry={entry} onUnavailable={unavailable} />,
      });
    }
  }
  const scope = JSON.stringify([itemId, presentation?.paper.id, presentation?.paper.rev, presentation?.permit,
    presentation?.attempt?.id, presentation?.attempt?.rev, source?.id, source?.rev]);
  if (referencesAllowed && source) items.push({ id: [source.id, source.rev].join('/'), label: '回看原题', content: <SourcePreview source={source} /> });
  if (referencesAllowed && previous) items.push({ id: 'answer', label: '回看这次作答', content: previous });
  const resolvedCalcBindings = calcBindings && calcBindings.length > 0 ? calcBindings : presentation?.calcBindings;
  const resolvedCalcVerification = calcVerification ?? presentation?.calcVerification;
  return (
    <>
      <ReadingDrawer key={scope} items={items} />
      {(resolvedCalcBindings?.length || resolvedCalcVerification) && (
        <CalcBindingStrip bindings={resolvedCalcBindings} verification={resolvedCalcVerification} label="本题核验数值" />
      )}
    </>
  );
}
