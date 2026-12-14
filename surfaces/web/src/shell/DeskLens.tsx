import type { ReactNode } from 'react';
import { Icon } from '../icons';
import { DialogHost, EmbeddedDialogContext } from '../ui/DialogHost';
import type { ReferenceRequest } from './AppShell';
import { BacktraceSlotView } from './BacktraceSlotView';
import { CompanionLensSlot, type CompanionLensSlotProps } from './CompanionLensSlot';
import type { BacktraceLensPayload, DeskLensSlot, OpenDeskLensDetail, SpoilerShieldState } from './desk-lens-events';
import { EmptySlot } from './DeskLensParts';
import { ReferenceWorkslot } from './ReferenceWorkslot';

export { CompanionLensSlot, type CompanionLensSlotProps };
export { CompanionCorePane, type CompanionCorePaneProps, type DrawerFocus } from './CompanionCorePane';
export { canSteerCompanionTurn } from './companion-steer';
export { materialSections } from './CompanionMaterialFocus';
export { providerDisplayName } from './companion-route';
export { isTurnOnlySession } from './private-turn';

const AUTO_SPOILER_ROUTE = /^\/(?:papers\/[0-9A-HJKMNP-TV-Z]{26}|classroom\/(?:session|[0-9A-HJKMNP-TV-Z]{26}))(?:[/?#]|$)/;
const LENS_TABS: readonly { id: DeskLensSlot; label: string }[] = [{ id: 'companion', label: '同伴' },
  { id: 'reference', label: '参考材料' }, { id: 'backtrace', label: '来源对照' }];
export const DEFAULT_SPOILER_LABEL = '同伴侧栏只给提示，不直接透答案';

export const resolveSpoilerShield = (route: string, explicit?: SpoilerShieldState): SpoilerShieldState =>
  explicit ?? (AUTO_SPOILER_ROUTE.test(route) ? { active: true, label: DEFAULT_SPOILER_LABEL } : { active: false });
export const SpoilerShieldBanner = ({ shield }: { shield?: SpoilerShieldState | undefined }) => (!shield?.active ? null : (
  <div className="desk-lens-spoiler-bar" role="status" data-spoiler-shield="true"><Icon name="lock" />
    <span>{shield.label || DEFAULT_SPOILER_LABEL}</span>{shield.reason && <small>{shield.reason}</small>}</div>
));

export type UnifiedDeskLensProps = Omit<CompanionLensSlotProps, 'onOpenCompanion'> & {
  margin?: OpenDeskLensDetail['margin'];
  slot: DeskLensSlot;
  onSlotChange: (slot: DeskLensSlot) => void;
  onClose: () => void;
  onNavigate: (href: string) => void;
  referenceRequest?: ReferenceRequest | undefined;
  onNavigateOriginal: (href: string, returnToReading: () => void) => void;
  onReturnNavigate: (href: string) => void;
  backtrace?: BacktraceLensPayload | undefined;
  onAskFromBacktrace: (payload: BacktraceLensPayload) => void;
  onInspectBacktraceReference?: ((payload: BacktraceLensPayload) => void) | undefined;
  spoilerShield?: SpoilerShieldState | undefined;
};

export function UnifiedDeskLens(p: UnifiedDeskLensProps) {
  const effectiveShield = resolveSpoilerShield(p.route, p.spoilerShield);
  const refPane = p.referenceRequest ? (
    <EmbeddedDialogContext.Provider value={true}>
      <ReferenceWorkslot open={p.open} request={p.referenceRequest} onClose={p.onClose} onNavigate={p.onNavigate}
        onNavigateOriginal={p.onNavigateOriginal} onReturnNavigate={p.onReturnNavigate} />
    </EmbeddedDialogContext.Provider>
  ) : <EmptySlot title="参考材料槽" description="点击正文引文、教材注脚或先修对读，材料会固定显示在这里，不打断当前学习。" />;
  const panels: Record<DeskLensSlot, ReactNode> = {
    companion: <>
      {p.open && p.margin && <div className="desk-lens-margin" ref={p.margin} />}
      <CompanionLensSlot {...p} onOpenCompanion={p.onNavigate} />
    </>,
    reference: refPane,
    backtrace: <BacktraceSlotView payload={p.backtrace} onNavigate={p.onNavigate}
      onAskCompanion={p.onAskFromBacktrace} onOpenReference={p.onInspectBacktraceReference} />,
  };
  const stickySubbar = (
    <div className="desk-lens-subbar">
      <div className="desk-lens-tabs" role="tablist" aria-label="同伴侧栏选项">{LENS_TABS.map(tab => (
        <button key={tab.id} type="button" role="tab" className="desk-lens-tab" aria-selected={p.slot === tab.id}
          data-active={p.slot === tab.id ? 'true' : undefined} onClick={() => p.onSlotChange(tab.id)}>{tab.label}</button>
      ))}</div>
      <SpoilerShieldBanner shield={effectiveShield} />
    </div>
  );
  return (
    <DialogHost open={p.open} variant="side" dockable onClose={p.onClose} showScrim={false} dataSpoilerShield={effectiveShield.active}
      className="desk-lens-sheet companion-sheet" title="同伴侧栏" ariaLabel="同伴侧栏" stickySubbar={stickySubbar}>
      {LENS_TABS.map(tab => <div key={tab.id} className="desk-lens-slot" role="tabpanel"
        aria-label={tab.label} hidden={p.slot !== tab.id}>{panels[tab.id]}</div>)}
    </DialogHost>
  );
}
