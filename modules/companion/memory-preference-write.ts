import { mapKernelError } from '@mangekyo/kernel';

type PreferenceAction = 'declare' | 'revise' | 'retract';
type RequestError = (status: number, message: string) => Error;

export function validateMemoryPreference(action: PreferenceAction, input: Record<string, unknown>, fail: RequestError) {
  const { text, expectedRev } = input;
  if (input.action !== undefined && input.action !== action) throw fail(400, '偏好操作无效。');
  if (action !== 'retract') {
    if (typeof text !== 'string' || !text.trim() || !text.isWellFormed() || text.includes('\0'))
      throw fail(400, '请输入有效的学习偏好。');
    if (text.length > 600) throw fail(400, '偏好文字超出长度限制。');
  }
  if (action !== 'declare' && (typeof expectedRev !== 'number' || !Number.isInteger(expectedRev) || expectedRev < 1 || expectedRev > 2_147_483_647))
    throw fail(400, '偏好版本无效，请刷新后再试。');
}

export function memoryPreferenceWriteError(error: unknown, fail: RequestError): Error {
  const changed = () => fail(409, '这条偏好已变更或无法修改，请刷新后再试。');
  return mapKernelError(error, {
    revision_conflict: changed, denied: changed, not_found: changed, retracted: changed,
    purpose_write_denied: changed, duplicate_command: changed, already_exists: changed,
  });
}
