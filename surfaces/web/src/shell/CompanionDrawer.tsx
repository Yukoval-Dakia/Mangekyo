import { DialogHost } from '../ui';
import {
  CompanionLensSlot, resolveSpoilerShield, SpoilerShieldBanner,
  type CompanionLensSlotProps, type DrawerFocus,
} from './DeskLens';

export type { DrawerFocus };
export type CompanionDrawerProps = CompanionLensSlotProps & { onClose: () => void };

/** Standalone side-sheet Companion wrapper delegating to DeskLens CompanionCorePane (`mode="lens"`). */
export function CompanionDrawer({ onClose, ...slotProps }: CompanionDrawerProps) {
  const shield = resolveSpoilerShield(slotProps.route);
  return (
    <DialogHost
      open={slotProps.open} variant="side" dockable onClose={onClose} showScrim={false} dataSpoilerShield={shield.active}
      className="companion-sheet" title="学习同伴" ariaLabel="学习同伴"
      stickySubbar={shield.active ? <SpoilerShieldBanner shield={shield} /> : undefined}
    >
      <CompanionLensSlot {...slotProps} />
    </DialogHost>
  );
}
