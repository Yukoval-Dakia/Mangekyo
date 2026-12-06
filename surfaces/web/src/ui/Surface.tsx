import type { HTMLAttributes, ReactNode } from 'react';

export type SurfaceTone = 'lowest' | 'low' | 'default' | 'high' | 'primary';
export type SurfacePad = 'none' | 'compact' | 'comfortable';

export function SurfaceCard({
  as = 'div',
  tone = 'low',
  pad = 'comfortable',
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLElement> & {
  as?: 'div' | 'section' | 'article' | 'aside' | undefined;
  tone?: SurfaceTone | undefined;
  pad?: SurfacePad | undefined;
  children: ReactNode;
}) {
  const Tag = as;
  return (
    <Tag
      {...rest}
      className={className ? `m3-card ${className}` : 'm3-card'}
      data-tone={tone}
      data-pad={pad === 'none' ? undefined : pad}
    >
      {children}
    </Tag>
  );
}

export function SegmentedList({
  className,
  ariaLabel,
  children,
}: {
  className?: string | undefined;
  ariaLabel?: string | undefined;
  children: ReactNode;
}) {
  return (
    <ul className={className ? `m3-segmented-list ${className}` : 'm3-segmented-list'} aria-label={ariaLabel}>
      {children}
    </ul>
  );
}

export function SegmentedItem({
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLLIElement> & { children: ReactNode }) {
  return (
    <li {...rest} className={className ? `m3-segmented-item ${className}` : 'm3-segmented-item'}>
      {children}
    </li>
  );
}
