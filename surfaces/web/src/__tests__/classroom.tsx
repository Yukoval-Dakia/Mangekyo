import type { ComponentProps } from 'react';
import { vi } from 'vitest';
import type { Classroom, HandoutBlock } from '../classroom-contract';
import { ClassroomHandoutPane } from '../ClassroomHandoutPane';

export function classroom(id: string, sessionId: string, topic: string, fields: Partial<Classroom> = {}): Classroom {
  return { id, sessionId, topic, rev: 1, minutes: 10, status: 'active', activeStepId: null, steps: [], ...fields };
}

export const shortQuestion = (
  id: string, title: string, prompt: string, ref = 'i' + id, status: HandoutBlock['status'] = 'unpresented',
): Extract<HandoutBlock, { kind: 'question' }> => ({
  id, title, status, kind: 'question', questionRef: { id: ref, rev: 1, source: 'inline' },
  snapshot: { kind: 'short-answer', prompt },
});

export function handoutPane(room: Classroom, props: Partial<ComponentProps<typeof ClassroomHandoutPane>> = {}) {
  return (
    <ClassroomHandoutPane room={room} focusedBlockId={null} onFocusBlock={vi.fn()}
      onRoomUpdated={vi.fn()} onArchive={async () => false} archiving={false} {...props} />
  );
}
