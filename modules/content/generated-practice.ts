import {
  commandId, createCommandReadContext, listFactIds, listFactsStatus, randomInt, readCurrentFactValues,
  readFactCommandBirth, SlotReadError, type CommandId, type FactId, type ReadTransaction,
} from '@mangekyo/kernel';
import { arithmeticBounds, arithmeticPractice, arithmeticQuestionId, independentArithmeticV1 } from './views/arithmetic-practice.ts';
import { isPlainObject } from './views/parse.ts';
import { questionStateType } from './views/question-state.ts';

export class PracticeAdmissionError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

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

async function findPriorPractice(tx: ReadTransaction, cmd: CommandId): Promise<{ readonly practice: unknown } | undefined> {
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

async function isPracticeIdUnavailable(tx: ReadTransaction, id: FactId): Promise<boolean> {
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

export async function resolvePracticeAdmission(
  tx: ReadTransaction, command: string, requested: ReturnType<typeof parsePracticeAdmission>,
) {
  if (!('generate' in requested)) return requested;
  const prior = await findPriorPractice(tx, commandId(command));
  const { operation } = requested;
  if (prior) {
    const previous = prior.practice ? arithmeticPractice(prior.practice) : undefined;
    if (!previous || previous.generation !== independentArithmeticV1 || previous.operation !== operation) {
      throw new PracticeAdmissionError(409, '同一个请求标识已经用于不同练习。');
    }
    return previous;
  }
  const [minimum, upper] = arithmeticBounds(operation);
  for (let attempt = 0; attempt < 4; attempt++) {
    const practice = arithmeticPractice({
      operation, generation: independentArithmeticV1,
      left: randomInt(minimum, upper), right: randomInt(minimum, upper),
    });
    const id = await arithmeticQuestionId(practice);
    if (!await isPracticeIdUnavailable(tx, id)) return practice;
  }
  throw new PracticeAdmissionError(503, '暂时无法生成新的练习，请重试。');
}
