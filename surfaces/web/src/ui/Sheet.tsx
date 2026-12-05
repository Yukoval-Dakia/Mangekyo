import type { ReactNode } from 'react';
import { DialogHost, type DialogHostProps } from './DialogHost';

export type SideSheetProps = Omit<DialogHostProps, 'variant'>;

export function SideSheet(props: SideSheetProps) {
  return <DialogHost {...props} variant="side" />;
}

export function ModalDialog(props: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  footer?: ReactNode;
  className?: string | undefined;
  children: ReactNode;
}) {
  return <DialogHost {...props} variant="modal" />;
}
