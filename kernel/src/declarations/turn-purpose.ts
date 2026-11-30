/** Reserved for a single turn and its input and result witnesses. */
export function turnOnlyPurpose(turnId: string): string {
  return 'turn-only:' + turnId;
}
