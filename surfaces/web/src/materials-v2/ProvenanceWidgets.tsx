import { Message } from '../message';
import { QuestionStructureView, isQuestionStructure } from '../iqdb';
import { isUlid } from '../shared/safe-values';
import type { QuestionStructureWire } from '../iqdb';
import { Button, Disclosure } from '../ui';

export function CiteIcon() {
  return (
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 6.5C4 5.1 5.1 4 6.5 4h11C18.9 4 20 5.1 20 6.5v8c0 1.4-1.1 2.5-2.5 2.5H11l-4.5 3.5V17H6.5C5.1 17 4 15.9 4 14.5v-8Z" />
      <path d="M8.5 9h7" />
      <path d="M8.5 12.5h4.5" />
    </svg>
  );
}

export function RefreshIcon() {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 6v5h-5" />
      <path d="M20 11a8 8 0 0 0-15.5-3" />
      <path d="M4 18v-5h5" />
      <path d="M4 15a8 8 0 0 0 15.5 3" />
    </svg>
  );
}

export function ViewProvenanceLink({
  id,
  onNavigate,
}: {
  readonly id: string | undefined;
  readonly onNavigate?: ((href: string) => void) | undefined;
}) {
  if (!isUlid(id)) return null;
  const href = `/materials/records/${encodeURIComponent(id)}`;
  return (
    <Button variant="text" size="sm" href={href} onNavigate={onNavigate}>
      查看溯源
    </Button>
  );
}

export function QuestionBody({ prompt, structure }: { readonly prompt: string | null | undefined; readonly structure?: unknown }) {
  if (isQuestionStructure(structure)) return <QuestionStructureView structure={structure} />;
  return <Message text={prompt ?? ''} />;
}

export function PromptDisclosure({
  prompt,
  structure,
  summary,
}: {
  readonly prompt: string | null | undefined;
  readonly structure?: QuestionStructureWire | undefined;
  readonly summary?: string | undefined;
}) {
  if (!prompt && !structure) return null;
  const structured = structure !== undefined;
  return (
    <Disclosure variant="card" lazy className="mv2-prompt-details" summary={structured ? `查看题面${structure.parts.length ? ` · ${structure.parts.length} 小问` : ''}` : '查看题面'}>
      <div className="mv2-prompt-body">
        {summary && structured && structure.parts.length > 0 ? (
          <div className="mv2-compound-summary"><Message text={summary} /></div>
        ) : null}
        <QuestionBody prompt={prompt} structure={structure} />
      </div>
    </Disclosure>
  );
}
