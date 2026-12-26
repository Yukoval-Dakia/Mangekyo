import {
  openDurableJobs, readDurableJobRequest, type Db, type DurableJobHandler,
  type DurableJobManager, type LearnerId,
} from '@mangekyo/kernel/host-api';
import { type createLanePreemptionController, withActivityProgressPulse } from '@mangekyo/temporal';
import type { openClassrooms } from '../classroom-workbook/classroom.ts';
import type { FacultySpendReservation } from '../core/faculty-model-budget.ts';
import { RequestError, studioHost } from '../core/identity.ts';
import { prepareClassroomHandout } from '../knowledge/classroom-prep.ts';
import { scheduleMaintenance } from '../research/event-hooks.ts';
import { maintenanceQueue, prepareMaintenance, type MaintenanceJobs } from '../research/maintenance-runtime.ts';
import {
  backgroundBlock, checkAgentSources, FACULTY_PREP_JOB_KIND,
  quietReason, readScheduledPrep, schedule_agent_job,
} from '../research/schedule-agent-job.ts';

export function openStudioJobs(
  db: Db, { learner, handlers }: {
    learner: LearnerId;
    handlers: ReturnType<typeof classroomJobHandlers> & Record<string, DurableJobHandler>;
  },
): MaintenanceJobs {
  const host = studioHost(db, { learner });
  const { prepare: prepareUser, ...user } = handlers.classroom_prep;
  const { prepare: prepareFaculty, ...faculty } = handlers[FACULTY_PREP_JOB_KIND];
  const jobs = openDurableJobs(db, {
    learner, handlers: { ...handlers, classroom_prep: user, [FACULTY_PREP_JOB_KIND]: faculty },
  });
  let warmed = false;
  const start: DurableJobManager['start'] = async (kind, raw) => {
    if (kind === 'research_maintenance')
      return (await scheduleMaintenance(db, jobs, { kind: 'explicit', options: prepareMaintenance(raw) }))!;
    if (kind !== 'classroom_prep' && kind !== FACULTY_PREP_JOB_KIND) return jobs.start(kind, raw);
    // Binding a route can take the learner lock itself. Prepare exactly once, before claiming.
    const prepare = kind === 'classroom_prep' ? prepareUser : prepareFaculty;
    const { input } = await prepare(raw);
    if (!warmed) {
      // The manager initializes its schema lazily. Finish that DDL outside the learner transaction.
      await jobs.list({ kind, limit: 1 });
      warmed = true;
    }
    const other = kind === 'classroom_prep' ? FACULTY_PREP_JOB_KIND : 'classroom_prep';
    return host.lockedTx(async tx => {
      if (await readDurableJobRequest(tx, other, input.prepRequestId)) {
        throw new RequestError(409, '备课请求不一致。');
      }
      return tx.withBoundQueries(() => jobs.start(kind, input));
    });
  };
  return {
    ...jobs, start, enqueueMaintenance: maintenanceQueue(jobs),
    async runAndWait<T>(kind: string, raw: Record<string, unknown>) {
      const job = await start(kind, raw);
      return (job.status === 'done' ? job : await jobs.waitForCompletion(job.id)).result as T;
    },
  };
}

export function classroomJobHandlers(
  db: Db, classroom: ReturnType<typeof openClassrooms>, jobs: () => DurableJobManager,
  preemption: ReturnType<typeof createLanePreemptionController>, reserve: FacultySpendReservation,
) {
  return {
    classroom_prep: {
      lane: 'user-async',
      prepare: input => classroom.prepareJob(input, jobs()),
      run: ctx => withActivityProgressPulse(() => classroom.runPreparation(ctx), { signal: ctx.signal }),
    },
    [FACULTY_PREP_JOB_KIND]: {
      lane: 'user-async',
      prepare: async raw => {
        const { requestId, topic, minutes, conceptId, rationale, budgetUsd, sources } = readScheduledPrep(raw);
        const prep = await classroom.prepareJob({ requestId, topic, minutes, conceptId, rationale });
        return { requestId: prep.requestId, input: { ...prep.input, budgetUsd, sources } };
      },
      run: ctx => withActivityProgressPulse(async () => {
        const { topic, minutes, conceptId, rationale, budgetUsd, sources } = ctx.input;
        if (ctx.checkpoint || !Array.isArray(sources) || typeof budgetUsd !== 'number'
          || !Number.isFinite(budgetUsd) || budgetUsd < 0 || budgetUsd > 0.25) return { skipped: true };
        const input = {
          topic, minutes, conceptId, rationale, budgetUsd, backgroundCruise: true,
          requestId: ctx.requestId, jobId: `job-${ctx.requestId}`,
        };
        const task = preemption.registerPreemptible(ctx.signal);
        try {
          const prepared = await schedule_agent_job.execute(db, {
            skillId: 'classroom-prep', basisDigest: JSON.stringify([topic, sources]), signal: task.signal, sources,
          }, async signal => {
            const lesson = await prepareClassroomHandout(input, {
              db, requestId: ctx.requestId, signal,
              async reserveFacultySpend(maximum, local) {
                // After a worker loss the outcome may be unknown. Never grant a fresh budget on recovery.
                if (!local) await ctx.saveCheckpoint({ reservationStarted: true });
                await reserve(maximum, local);
              },
            });
            if (lesson.reason === 'cruise_budget_zero') {
              throw new RequestError(409, '后台备课已暂停。', 'faculty_budget_exhausted');
            }
            return lesson;
          }, lesson => lesson.source === 'model');
          if (prepared.source !== 'model') return { skipped: true };
          return await classroom.prepInBackground(input, prepared, async tx => {
            const reason = await backgroundBlock(tx);
            if (reason) throw new RequestError(409, '后台备课已暂停。', reason);
            await checkAgentSources(tx, sources);
            task.signal.throwIfAborted();
          });
        } catch (error) {
          if (task.signal.aborted || quietReason(error)) return { skipped: true };
          throw error;
        } finally {
          task.dispose();
        }
      }, { signal: ctx.signal }),
    },
  } satisfies Record<string, DurableJobHandler>;
}
