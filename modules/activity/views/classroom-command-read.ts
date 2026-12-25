import type { FactId, ReadContext, Revision } from '@mangekyo/kernel';
import type { Classroom } from './classroom-values.ts';
import type { HandoutReading } from './classroom-handout.ts';
import type { studyTurn } from './turn-values.ts';

export type StudyTurnData = ReturnType<typeof studyTurn>;

export type AuthorizedClassroomSnapshot =
  | {
      readonly kind: 'create';
      readonly state: Classroom;
      readonly turn: { readonly id: FactId; readonly data: StudyTurnData };
    }
  | {
      readonly kind: 'existing';
      readonly rev: Revision;
      readonly state: Classroom;
      readonly origin: StudyTurnData;
      readonly generation?: 'pending' | 'ready' | 'failed' | undefined;
      readonly repreparedBlocks?: readonly Record<string, unknown>[];
      readonly failedStart?: 'model' | 'fallback';
      readonly reading?: HandoutReading;
      readonly routeMatches?: boolean | undefined;
      readonly adjustMeta?:
        | {
            readonly mode: 'adjust';
            readonly evidence: readonly unknown[];
            readonly noteOnly?: boolean | undefined;
            readonly evidenceTurn?: FactId | undefined;
          }
        | undefined;
      readonly sealed?: boolean | undefined;
      readonly resolvedQuestions?: ReadonlyMap<string, Record<string, unknown>> | undefined;
      readonly strictQuestionRef?: boolean | undefined;
      readonly handoutGuard?:
        | {
            readonly expectedHandoutRev?: number | undefined;
            readonly presentedIds?: readonly string[] | undefined;
            readonly answeredIds?: readonly string[] | undefined;
          }
        | undefined;
    };

const classroomRead = Symbol('classroomRead');
type ClassroomReader = (id: FactId) => Promise<AuthorizedClassroomSnapshot>;
type BindConcepts = (state: Classroom) => Promise<Classroom>;

export function bindClassroomRead(base: ReadContext, readAuthorized: ClassroomReader, bindConcepts: BindConcepts) {
  return Object.assign(base, { [classroomRead]: { readAuthorized, bindConcepts } });
}

export async function readAuthorizedClassroom(read: ReadContext, id: FactId) {
  const access = (read as ReadContext & { [classroomRead]?: { readAuthorized: ClassroomReader; bindConcepts: BindConcepts } })
    [classroomRead];
  if (!access) throw new Error('课堂命令须由正式宿主读取。');
  const snapshot = await access.readAuthorized(id);
  return { ...snapshot, bindConcepts: access.bindConcepts };
}
