import { useId, useState } from 'react';
import { isTransientPurpose, purposeCapsuleLabel, purposeChoices, purposePresets, transientRibbonLabel, type IntakePurpose } from './intake-purpose';

/** 单枚现场用途胶囊：四档物理隐喻大白话，点击展开菜单；`unavailable` 如实标注当前入口尚未支持的档位。 */
export function PurposeCapsule({
  value, onChange, disabled = false, unavailable = {},
}: {
  value: IntakePurpose;
  onChange: (purpose: IntakePurpose) => void;
  disabled?: boolean;
  unavailable?: Partial<Record<IntakePurpose, string>>;
}) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const ribbon = transientRibbonLabel(value);
  return (
    <div className="purpose-capsule" data-purpose-mode={isTransientPurpose(value) ? value : undefined}
      onKeyDown={event => { if (event.key === 'Escape') setOpen(false); }}>
      <button type="button" className="purpose-capsule-trigger" aria-label={`用途：${purposeCapsuleLabel(value)}`} aria-haspopup="menu"
        aria-expanded={open} aria-controls={menuId} disabled={disabled} onClick={() => setOpen(current => !current)}>
        <span>用途</span><strong>{purposeCapsuleLabel(value)}</strong><span aria-hidden="true">⌄</span>
      </button>
      {open && (
        <div id={menuId} className="purpose-capsule-menu" role="menu" aria-label="选择内容用途">
          {purposeChoices.map(choice => {
            const reason = unavailable[choice];
            return (
              <button type="button" role="menuitemradio" aria-checked={choice === value} aria-disabled={reason ? true : undefined} key={choice}
                onClick={() => { if (!reason) onChange(choice); setOpen(false); }}>
                <strong>{purposeCapsuleLabel(choice)}</strong>
                <span>{reason ?? purposePresets[choice].privacy}</span>
              </button>
            );
          })}
        </div>
      )}
      {ribbon && <span className="purpose-transient-ribbon" role="status">{ribbon}</span>}
    </div>
  );
}
