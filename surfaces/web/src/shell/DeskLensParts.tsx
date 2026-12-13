import type { ReactNode } from 'react';
import { Button, CalmEmptyCard } from '../ui';

type SmBtnProps = {
  v?: 'text' | 'tonal' | 'filled' | 'danger';
  type?: 'button' | 'submit';
  disabled?: boolean;
  title?: string;
  trailingIcon?: ReactNode;
  'aria-pressed'?: boolean;
  onClick?: () => void;
  children: ReactNode;
};
export const SmBtn = ({ v = 'text', ...p }: SmBtnProps) => <Button variant={v} size="sm" {...p} />;

export const EmptySlot = ({ title, description }: { title: string; description: string }) =>
  <div className="companion-sheet-scroll"><CalmEmptyCard compact title={title} description={description} /></div>;
