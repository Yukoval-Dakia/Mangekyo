import { defineWindowEvent } from './ui/event-bus';

export const proposalChanged = defineWindowEvent('mangekyo:proposal-changed');

export function subscribeProposals(reload: () => void) {
  const refresh = () => reload();
  window.addEventListener(proposalChanged.name, refresh);
  return () => window.removeEventListener(proposalChanged.name, refresh);
}
