import type { ReactNode } from 'react';

export function FloatingToolbar({
  orientation = 'horizontal',
  ariaLabel,
  className,
  children,
}: {
  orientation?: 'horizontal' | 'vertical' | undefined;
  ariaLabel: string;
  className?: string | undefined;
  children: ReactNode;
}) {
  const classes = [
    'm3-floating-bar',
    orientation === 'vertical' ? 'm3-floating-bar--vertical' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <div className={classes} role="toolbar" aria-label={ariaLabel} aria-orientation={orientation}>
      {children}
    </div>
  );
}
