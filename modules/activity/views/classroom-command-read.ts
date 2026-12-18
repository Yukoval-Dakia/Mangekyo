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
    };

const classroomRead = Symbol('classroomRead');

export function bindClassroomRead(
  base: ReadContext,
  readAuthorized: (id: FactId) => Promise<AuthorizedClassroomSnapshot>,
) {
  return Object.assign(base, { [classroomRead]: readAuthorized });
}

export function readAuthorizedClassroom(read: ReadContext, id: FactId): Promise<AuthorizedClassroomSnapshot> {
  const readAuthorized = (
    read as ReadContext & { [classroomRead]?: (id: FactId) => Promise<AuthorizedClassroomSnapshot> }
  )[classroomRead];
  if (!readAuthorized) throw new Error('课堂命令须由正式宿主读取。');
  return readAuthorized(id);
}
