import type { Db, DbQuery, DbTransaction, LearnerId, ReadTransaction } from './db/types.ts';

// Same installation lock as applyKernelSchema and ensureLearningRetrieval on clean and existing v24 stores.
export async function ensureAgentCheckpoints(db: Db) {
  await db.schemaTransaction(async tx => {
    await tx.query('SELECT pg_advisory_xact_lock(7264040, hashtext(current_schema()::text))');
    await defineAgentCheckpoints(tx);
  });
}

async function defineAgentCheckpoints(tx: DbQuery) {
  // JSON (not jsonb) preserves key order for EffectLedger request digests.
  await tx.query(`CREATE TABLE IF NOT EXISTS agent_checkpoints (
    learner_id text NOT NULL REFERENCES learners(id), session_id text NOT NULL, turn_id text NOT NULL, agent_id text NOT NULL,
    status text NOT NULL CHECK (status IN ('active', 'suspended', 'resumed', 'completed', 'abandoned')),
    checkpoint_id text, payload json,
    PRIMARY KEY (learner_id, session_id, turn_id),
    CHECK ((status IN ('suspended','resumed','completed')) = (payload IS NOT NULL)),
    CHECK ((status = 'suspended') = (checkpoint_id IS NOT NULL))
  )`);
  await tx.query(`CREATE UNIQUE INDEX IF NOT EXISTS agent_checkpoints_current ON agent_checkpoints (learner_id, session_id)
    WHERE status NOT IN ('abandoned', 'completed')`);
}

type AgentTurn = { turnId: string; agentId: string };
type Checkpoint = AgentTurn & { id: string; sessionId: string };

export function createAgentCheckpointStore(db: Db, learner: LearnerId, sessionId: string) {
  const write = <T>(run: (tx: DbTransaction) => Promise<T>) =>
    db.tx({ learner }, tx => tx.withLearnerWrite(() => run(tx)));
  const key = (turn: AgentTurn) => [learner, sessionId, turn.turnId, turn.agentId];
  const abandon = async (tx: DbTransaction, turnId?: string) => {
    const changed = await tx.query(
      `UPDATE agent_checkpoints SET status='abandoned', payload=NULL, checkpoint_id=NULL
       WHERE learner_id=$1 AND session_id=$2 AND status NOT IN ('abandoned', 'completed')
       AND ($3::text IS NULL OR (turn_id=$3 AND status='suspended' AND payload->'queued' IS NULL))`,
      [learner, sessionId, turnId ?? null],
    );
    return changed.rowCount > 0;
  };
  return {
    sessionId,
    begin: (turn: AgentTurn) => write(async tx => {
      const { rows: [prior] } = await tx.query<{
        agent_id: string; status: string; checkpoint_id: string | null; payload: unknown;
      }>(
        `SELECT agent_id, status, checkpoint_id, payload FROM agent_checkpoints
         WHERE learner_id=$1 AND session_id=$2 AND turn_id=$3 FOR UPDATE`,
        [learner, sessionId, turn.turnId],
      );
      if (prior) {
        if (prior.agent_id !== turn.agentId || prior.status === 'abandoned') throw new Error('Agent turn superseded');
        if (prior.status === 'active') return undefined;
        if (prior.status === 'completed') {
          const saved = prior.payload as { result?: unknown } | null;
          return { kind: 'completed' as const, result: saved?.result };
        }
        if (prior.status === 'suspended' && prior.checkpoint_id !== null) {
          const saved = prior.payload as { pending?: unknown; queued?: { content: string } };
          return {
            kind: 'suspended' as const, id: prior.checkpoint_id,
            payload: saved.queued ? saved.pending : prior.payload, ...(saved.queued && { queued: saved.queued }),
          };
        }
        return { kind: 'resumed' as const, payload: prior.payload };
      }
      await abandon(tx);
      await tx.insert('agent_checkpoints', {
        learner_id: learner, session_id: sessionId, turn_id: turn.turnId, agent_id: turn.agentId, status: 'active',
      });
      return undefined;
    }),
    abandon: (turnId: string) => write(tx => abandon(tx, turnId)),
    save: (ref: Checkpoint, payload: unknown) => write(async tx => {
      const changed = await tx.query(
        `UPDATE agent_checkpoints SET status='suspended', checkpoint_id=$5, payload=$6
         WHERE learner_id=$1 AND session_id=$2 AND turn_id=$3 AND agent_id=$4 AND status IN ('active','resumed')`,
        [...key(ref), ref.id, JSON.stringify(payload)],
      );
      if (!changed.rowCount) throw new Error('Agent turn superseded');
    }),
    take: (ref: Checkpoint, result: unknown) => write(async tx => {
      if (ref.sessionId !== sessionId) return undefined;
      const { rows } = await tx.query<{ status: string; checkpoint_id: string | null; payload: unknown }>(
        `SELECT status, checkpoint_id, payload FROM agent_checkpoints
         WHERE learner_id=$1 AND session_id=$2 AND turn_id=$3 AND agent_id=$4
         AND status IN ('suspended', 'completed') FOR UPDATE`,
        key(ref),
      );
      const row = rows[0];
      if (!row) return undefined;
      if (row.status === 'completed') {
        const saved = row.payload as { checkpointId?: string; resumedResult?: unknown; result?: unknown } | null;
        if (saved?.checkpointId === ref.id && JSON.stringify(saved.resumedResult) === JSON.stringify(result)) {
          return { kind: 'completed' as const, result: saved.result };
        }
        return undefined;
      }
      if (row.checkpoint_id !== ref.id) return undefined;
      const saved = row.payload as { pending?: unknown; queued?: unknown };
      if (saved.queued && JSON.stringify(saved.queued) !== JSON.stringify(result)) return undefined;
      await tx.query(
        `UPDATE agent_checkpoints SET status='resumed', checkpoint_id=NULL,
           payload=json_build_object('pending',COALESCE(payload->'pending',payload),'result',$4::json,'checkpointId',$5::text)
         WHERE learner_id=$1 AND session_id=$2 AND turn_id=$3`,
        [learner, sessionId, ref.turnId, JSON.stringify(result), ref.id],
      );
      return { kind: 'resumed' as const, pending: saved.queued ? saved.pending : row.payload };
    }),
    finish: (turn: AgentTurn, result: unknown) => write(async tx => {
      const changed = await tx.query(
        `UPDATE agent_checkpoints SET status='completed', checkpoint_id=NULL,
           payload=json_build_object(
             'result', $5::json,
             'checkpointId', CASE WHEN status='resumed' THEN payload->>'checkpointId' ELSE NULL END,
             'resumedResult', CASE WHEN status='resumed' THEN payload->'result' ELSE NULL END
           )
         WHERE learner_id=$1 AND session_id=$2 AND turn_id=$3 AND agent_id=$4 AND status IN ('active','resumed')`,
        [...key(turn), JSON.stringify(result)],
      );
      if (!changed.rowCount) throw new Error('Agent turn superseded');
    }),
    async status(turnId: string) {
      const { rows } = await db.query<{ status: string }>(
        'SELECT status FROM agent_checkpoints WHERE learner_id=$1 AND session_id=$2 AND turn_id=$3',
        [learner, sessionId, turnId],
      );
      return rows[0]?.status;
    },
    async readPending(turnId: string) {
      const { rows } = await db.query<{ payload: unknown }>(
        `SELECT payload FROM agent_checkpoints
         WHERE learner_id=$1 AND session_id=$2 AND turn_id=$3 AND status IN ('suspended', 'resumed')`,
        [learner, sessionId, turnId],
      );
      const row = rows[0];
      if (!row) return undefined;
      const saved = row.payload as { pending?: unknown } | null;
      return saved?.pending ?? row.payload;
    },
  };
}

/** Read by the public interaction id or by the current turn, always within the learner snapshot. */
export async function readAgentSuspension(
  tx: ReadTransaction, key: { turnId: string } | { interactionId: string },
) {
  const selector = 'turnId' in key ? 'turn_id' : "payload#>>'{request,interaction,id}'";
  const { rows } = await tx.query<Checkpoint & { payload: unknown }>(
    `SELECT session_id AS "sessionId", turn_id AS "turnId", agent_id AS "agentId", checkpoint_id AS id, payload
     FROM agent_checkpoints WHERE learner_id=$1 AND status='suspended' AND payload->'queued' IS NULL AND ${selector}=$2`,
    [tx.learner, 'turnId' in key ? key.turnId : key.interactionId],
  );
  return rows[0];
}

/** Claim in the answer command transaction. Keep the original ordered JSON intact for the worker. */
export async function queueAgentResponse(tx: DbTransaction, ref: Checkpoint, result: { content: string }) {
  const changed = await tx.query(
    `UPDATE agent_checkpoints SET payload=json_build_object('pending',payload,'queued',$5::json)
     WHERE learner_id=$1 AND session_id=$2 AND turn_id=$3 AND checkpoint_id=$4 AND status='suspended' AND payload->'queued' IS NULL`,
    [tx.learner, ref.sessionId, ref.turnId, ref.id, JSON.stringify(result)],
  );
  return changed.rowCount === 1;
}
