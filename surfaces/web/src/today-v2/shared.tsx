import type { MouseEvent, ReactNode } from 'react';
import { handleInternalLinkClick } from '../shared/safe-navigation';

export type ChipTone = 'default' | 'forest' | 'amber' | 'neutral';

export function Chip({ tone = 'default', children }: { tone?: ChipTone; children: ReactNode }) {
  return <span className={tone === 'default' ? 'tv2-chip' : `tv2-chip tv2-chip--${tone}`}>{children}</span>;
}

export function BreathDot() {
  return <span className="tv2-dot tv2-dot--breath" aria-hidden="true" />;
}

export function Dot({ tone = 'forest' }: { tone?: 'forest' | 'amber' }) {
  return <span className={'tv2-dot' + (tone === 'amber' ? ' tv2-dot--amber' : '')} aria-hidden="true" />;
}

export function InlineToggle({
  open,
  onToggle,
  closed,
  opened,
}: {
  open: boolean;
  onToggle: () => void;
  closed: string;
  opened: string;
}) {
  return (
    <button type="button" className="tv2-details-toggle" aria-expanded={open} onClick={onToggle}>
      <span>{open ? opened : closed}</span>
      <svg
        className={'tv2-chevron' + (open ? ' tv2-chevron--open' : '')}
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </button>
  );
}

export function handleSpaNavigation(
  event: MouseEvent<HTMLAnchorElement>,
  href: string,
  onNavigate?: (target: string) => void,
) {
  handleInternalLinkClick(event, href, onNavigate, false);
}

const ULID_PATTERN = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;
const TECHNICAL_TOKEN_PATTERN =
  /^(?:[a-z0-9_-]+\/[a-z0-9_.-]+(?:@\d+)?|[a-z0-9_-]+:[a-z0-9_.-]+(?:@\d+)?|[0-9A-HJKMNP-TV-Z]{26}(?:@\d+)?|[a-zA-Z0-9_-]+@\d+|(?:activityId|methodVersion|accessEpoch|rev|blockId|questionId|expectedRev|requestId)[:=]?.*)$/;

export function isTechnicalIdentifier(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || ULID_PATTERN.test(trimmed) || TECHNICAL_TOKEN_PATTERN.test(trimmed)) return true;
  return /\b(?:activityId|methodVersion|accessEpoch|expectedRev|requestId)\b/i.test(trimmed);
}

export function cleanHumanText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed && !isTechnicalIdentifier(trimmed) ? trimmed : undefined;
}

export function filterHumanEvidence(evidence: readonly string[]): {
  readable: string[];
  hiddenRecordCount: number;
} {
  const readable: string[] = [];
  let hiddenRecordCount = 0;
  for (const item of evidence) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (isTechnicalIdentifier(trimmed)) hiddenRecordCount += 1;
    else if (!readable.includes(trimmed)) readable.push(trimmed);
  }
  return { readable, hiddenRecordCount };
}

export function formatFeedTime(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime()) || !/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed;
  const now = new Date();
  const diffMs = now.getTime() - parsed.getTime();
  if (diffMs >= 0 && diffMs < 60_000) return '刚刚';
  const sameDay =
    now.getFullYear() === parsed.getFullYear() &&
    now.getMonth() === parsed.getMonth() &&
    now.getDate() === parsed.getDate();
  const hhmm = parsed.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (sameDay) return `今天 ${hhmm}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    yesterday.getFullYear() === parsed.getFullYear() &&
    yesterday.getMonth() === parsed.getMonth() &&
    yesterday.getDate() === parsed.getDate();
  if (isYesterday) return `昨天 ${hhmm}`;
  return now.getFullYear() === parsed.getFullYear()
    ? `${parsed.getMonth() + 1}月${parsed.getDate()}日 ${hhmm}`
    : `${parsed.getFullYear()}年${parsed.getMonth() + 1}月${parsed.getDate()}日`;
}

export function formatFileSize(bytes: number | undefined): string | undefined {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return undefined;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function MediaPlaceholder({ mediaType, isLink }: { mediaType?: string; isLink?: boolean }) {
  const label = isLink
    ? '链接'
    : mediaType === 'application/pdf'
      ? 'PDF'
      : mediaType?.startsWith('image/')
        ? '图片'
        : mediaType === 'text/markdown'
          ? 'MD'
          : '文本';
  const path = isLink
    ? 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'
    : mediaType?.startsWith('image/')
      ? 'M3 6.5A2.5 2.5 0 0 1 5.5 4h13A2.5 2.5 0 0 1 21 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5zM21 16l-5-5-8 8'
      : 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M9 15h6';
  return (
    <span className="tv2-thumb-glyph" aria-hidden="true">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
        <path d={path} />
      </svg>
      <span>{label}</span>
    </span>
  );
}
