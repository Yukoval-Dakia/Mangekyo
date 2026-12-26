import { act } from 'react';
import { vi } from 'vitest';
import * as transport from '../../api.ts';
import { resetPaperHintWitnesses } from '../companion-paper-hints';
import { turn } from './companion-fixtures';

export function resetSession() {
  vi.unstubAllGlobals().restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  resetPaperHintWitnesses();
  history.replaceState(null, '', '/');
}

export const pendingSession = (id = 'session', turns = [turn]): transport.Session => ({
  id, currentTurnId: 't2', caseId: 'companion', status: 'pending', turns,
});

export const textPrompt = (checkId: string, label: string, fallback: string, skippable?: boolean) => ({
  checkId, fallback, ...(skippable !== undefined && { skippable }),
  promptMkx: `<InputSlot inputKind="text" label="${label}" bindSlot="s"/>`,
  slots: [{ slotId: 's', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
});

export function mockCompanionReplies(id: (index: number) => string, message: string) {
  const sent: Record<string, unknown>[] = [];
  const saves: unknown[] = [];
  vi.spyOn(transport, 'api').mockImplementation(async (path, init) => {
    const body = (init?.body ?? {}) as Record<string, unknown>;
    if (path === '/me/open-questions') saves.push(body);
    if (path !== '/sessions') return {};
    sent.push(body);
    return {
      id: id(sent.length), caseId: 'companion', status: 'ready', currentTurnId: 't1',
      turns: [{ ...turn, answer: String(body.question ?? ''), message }],
    };
  });
  return { sent, saves };
}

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
