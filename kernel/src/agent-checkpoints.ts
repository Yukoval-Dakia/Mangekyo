import type { Db, DbQuery, DbTransaction, LearnerId } from './db/types.ts';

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
    status text NOT NULL CHECK (status IN ('active', 'suspended', 'resumed', 'abandoned')),
    checkpoint_id text, payload json,
    PRIMARY KEY (learner_id, session_id, turn_id),
    CHECK ((status IN ('suspended','resumed')) = (payload IS NOT NULL)),
    CHECK ((status = 'suspended') = (checkpoint_id IS NOT NULL))
  )`);
  await tx.query(`CREATE UNIQUE INDEX IF NOT EXISTS agent_checkpoints_current ON agent_checkpoints (learner_id, session_id)
    WHERE status <> 'abandoned'`);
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
       WHERE learner_id=$1 AND session_id=$2 AND status <> 'abandoned'
       AND ($3::text IS NULL OR (turn_id=$3 AND status='suspended'))`,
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
        if (prior.status === 'active') return;
        return { id: prior.checkpoint_id, payload: prior.payload };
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
      const { rows } = await tx.query<{ payload: unknown }>(
        `SELECT payload FROM agent_checkpoints WHERE learner_id=$1 AND session_id=$2 AND turn_id=$3
         AND agent_id=$4 AND checkpoint_id=$5 AND status='suspended' FOR UPDATE`,
        [...key(ref), ref.id],
      );
      if (!rows.length) return undefined;
      await tx.query(
        `UPDATE agent_checkpoints SET status='resumed', checkpoint_id=NULL,
           payload=json_build_object('pending',payload,'result',$4::json)
         WHERE learner_id=$1 AND session_id=$2 AND turn_id=$3`,
        [learner, sessionId, ref.turnId, JSON.stringify(result)],
      );
      return rows[0]!.payload;
    }),
    finish: (turn: AgentTurn) => write(async tx => {
      await tx.query(
        `DELETE FROM agent_checkpoints WHERE learner_id=$1 AND session_id=$2 AND turn_id=$3
         AND agent_id=$4 AND status IN ('active','resumed')`,
        key(turn),
      );
    }),
    async status(turnId: string) {
      const { rows } = await db.query<{ status: string }>(
        'SELECT status FROM agent_checkpoints WHERE learner_id=$1 AND session_id=$2 AND turn_id=$3',
        [learner, sessionId, turnId],
      );
      return rows[0]?.status;
    },
  };
}
