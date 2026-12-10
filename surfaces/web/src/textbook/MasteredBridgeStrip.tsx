import { useState } from 'react';
import { openDeskLens } from '../shell/desk-lens-events';

export type MasteredBridgeData = {
  readonly edgeId: string;
  readonly sourceConceptId: string;
  readonly sourceTitle: string;
  readonly sourceDiscipline: string | null;
  readonly targetConceptId: string;
  readonly targetTitle: string;
  readonly targetDiscipline: string | null;
  readonly quietLine: string;
  readonly sourceForm: string;
  readonly targetForm: string;
  readonly sharedCore: string;
  readonly provenanceRef?: {
    readonly label: string;
    readonly href: string;
    readonly sourceId?: string | undefined;
    readonly sourceRev?: number | undefined;
  } | undefined;
};

/** MAN-135 静音旧知引桥：默态仅 1 行极淡边注，点击原地展开 2 行渐进对齐与 ReferenceWorkslot 溯源微链接，0 跳转/0 测验。 */
export function MasteredBridgeStrip({ bridge }: { readonly bridge?: MasteredBridgeData | null | undefined }) {
  const [open, setOpen] = useState(false);
  if (!bridge) return null;
  const prov = bridge.provenanceRef;
  return (
    <aside className="tb-mastered-bridge" aria-label="跨科已稳旧知静音引桥">
      <button type="button" className="tb-mastered-bridge-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        {bridge.quietLine}
      </button>
      {open && (
        <div className="tb-mastered-bridge-body">
          <p className="tb-mastered-bridge-align">
            <strong>{bridge.sourceForm}</strong>
            <span aria-hidden="true"> ↔ </span>
            <strong>{bridge.targetForm}</strong>
          </p>
          <p className="tb-mastered-bridge-core">
            核心共性：{bridge.sharedCore}
            {prov && (
              <button
                type="button"
                className="text-button tb-mastered-bridge-ref"
                onClick={() => openDeskLens('reference', {
                  title: prov.label,
                  conceptId: bridge.sourceConceptId,
                  conceptTitle: bridge.sourceTitle,
                  ...(prov.sourceId ? { sourceId: prov.sourceId } : {}),
                  ...(prov.sourceRev !== undefined ? { sourceRev: prov.sourceRev } : {}),
                  summary: bridge.sharedCore,
                })}
              >
                {prov.label}
              </button>
            )}
          </p>
        </div>
      )}
    </aside>
  );
}
