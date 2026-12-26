import { act } from 'react';
import { vi } from 'vitest';
import * as transport from '../../api.ts';

export function sessionStream(readyState?: number) {
  const stream = Object.assign(new EventTarget(), { close: vi.fn() },
    readyState === undefined ? {} : { readyState }) as unknown as EventSource;
  function emit(type: string, data: object, lastEventId = '') {
    stream.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data), lastEventId }));
  }
  const complete = (session: object) => act(async () => emit('complete', { session }));
  const revoke = (sessionId: string, turnId: transport.Session['currentTurnId']) => act(async () => {
    emit('mount-permissions', { sessionId, authorizedMountIds: [], unavailableTurnIds: [turnId] });
  });
  return { stream, emit, complete, revoke };
}

export function mockSessionStream(readyState?: number) {
  const events = sessionStream(readyState);
  vi.spyOn(transport, 'sessionEvents').mockReturnValue(events.stream);
  return events;
}
