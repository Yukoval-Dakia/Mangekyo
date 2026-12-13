import { Button } from '../ui';
import { useCareAction } from './care-pause';

export function CarePauseNotice() {
  const { busy, message, resume } = useCareAction();
  return (
    <aside className="care-pause-notice" role="status" aria-label="关怀暂停">
      <span>{message || '提醒已暂停，安心歇一歇。'}</span>
      <Button variant="text" size="sm" disabled={busy} onClick={resume}>恢复学习节奏</Button>
    </aside>
  );
}
