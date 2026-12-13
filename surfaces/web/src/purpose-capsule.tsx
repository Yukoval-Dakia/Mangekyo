import { useEffect, useId, useRef, useState } from 'react';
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
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  useEffect(() => {
    if (disabled) setOpen(false);
    else if (open) menu.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
  }, [disabled, open]);
  return (
    <div className="purpose-capsule" data-purpose-mode={isTransientPurpose(value) ? value : undefined}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
      onKeyDown={event => {
        if (event.key === 'Escape' && open) {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
        if (disabled || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        if (!open) return setOpen(true);
        const items = Array.from(menu.current?.querySelectorAll('button') ?? []);
        const index = items.findIndex(item => item === event.target);
        const offset = event.key === 'ArrowDown' ? 1 : -1;
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + offset + items.length) % items.length;
        items[next]?.focus();
      }}>
      <button ref={trigger} type="button" className="purpose-capsule-trigger" aria-label={`用途：${purposeCapsuleLabel(value)}`} aria-haspopup="menu"
        aria-expanded={open} aria-controls={menuId} disabled={disabled} onClick={() => setOpen(current => !current)}>
        <span>用途</span><strong>{purposeCapsuleLabel(value)}</strong><span aria-hidden="true">⌄</span>
      </button>
      {open && (
        <div ref={menu} id={menuId} className="purpose-capsule-menu" role="menu" aria-label="选择内容用途">
          {purposeChoices.map(choice => {
            const reason = unavailable[choice];
            return (
              <button type="button" role="menuitemradio" tabIndex={-1} aria-checked={choice === value}
                aria-disabled={reason ? true : undefined} key={choice}
                onClick={() => { if (!disabled && !reason) onChange(choice); close(); }}>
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
