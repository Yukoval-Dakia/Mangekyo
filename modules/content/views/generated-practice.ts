import {
  createCommandReadContext, listFactIds, listFactsStatus, readCurrentFactValues,
  readFactCommandBirth, SlotReadError, type CommandId, type FactId, type ReadTransaction,
} from '@mangekyo/kernel';
import { arithmeticPractice } from './arithmetic-practice.ts';
import { isPlainObject } from './parse.ts';
import { questionStateType } from './question-state.ts';

export function parsePracticeAdmission(definition: Record<string, unknown>) {
  if (definition.generate !== true) {
    if ('generation' in definition) throw new Error('生成方式由练习服务分配。');
    return arithmeticPractice(definition);
  }
  const { operation } = definition;
  if (Object.keys(definition).length !== 2 || (operation !== 'add' && operation !== 'subtract' && operation !== 'multiply')) {
    throw new Error('随机练习只需要指定运算。');
  }
  return { generate: true, operation } as const;
}

export async function findPriorPractice(tx: ReadTransaction, cmd: CommandId): Promise<{ readonly practice: unknown } | undefined> {
  const stateIds = await listFactIds(tx, { types: [questionStateType], includeRetracted: true });
  if (!stateIds.length) return undefined;
  const states = await readCurrentFactValues(tx, stateIds);
  const candidateIds = states
    .filter(({ value }) => !isPlainObject(value) || typeof value.questionId !== 'string' || value.arithmeticPractice !== undefined)
    .map(row => row.id);
  for (const id of candidateIds) {
    const birth = await readFactCommandBirth(tx, id, { rev: 1, commandId: cmd, factType: questionStateType });
    if (!birth) continue;
    const input = isPlainObject(birth.commandInput) && isPlainObject(birth.commandInput.input) ? birth.commandInput.input : undefined;
    return { practice: input?.arithmeticPractice };
  }
  return undefined;
}

export async function isPracticeIdUnavailable(tx: ReadTransaction, id: FactId): Promise<boolean> {
  if ((await listFactsStatus(tx, [id])).length > 0) return true;
  try {
    await createCommandReadContext(tx, 'storage').slot(
      { learner: tx.learner, type: 'content.generatedPractice', key: id },
      { mode: 'following' },
    );
    return false;
  } catch (error) {
    if (error instanceof SlotReadError) return error.reason === 'erased';
    throw error;
  }
}
