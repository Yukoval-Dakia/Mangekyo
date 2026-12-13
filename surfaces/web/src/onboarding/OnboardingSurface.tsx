import { EmptyIcebreaker, type EmptyIcebreakerProps } from './EmptyIcebreaker';
import { Button } from '../ui';
import '../today-v2/today-v2.css';

export type OnboardingSurfaceProps = Omit<EmptyIcebreakerProps, 'onReceiptChange'>;

export function OnboardingSurface({ onNavigate, onApplied, ...props }: OnboardingSurfaceProps) {
  return (
    <div className="tv2">
      <EmptyIcebreaker
        {...props} onNavigate={onNavigate} onReceiptChange={() => onApplied?.()}
        onApplied={onApplied}
      />
      <Button variant="text" href="/today" onNavigate={onNavigate}>去今天</Button>
    </div>
  );
}
