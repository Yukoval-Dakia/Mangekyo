type RoundResult<T> = { readonly done: true; readonly value: T } | { readonly done: false };

type AgentLoop<Prepared, Context, Reply, Finished, Result> = {
  readonly maxRounds: number;
  readonly prepareRound: (round: number) => Prepared | Promise<Prepared>;
  readonly transformContext: (prepared: Prepared) => Context | Promise<Context>;
  readonly streamModel: (round: number, prepared: Prepared, context: Context) => Promise<Reply>;
  readonly executeToolBatch: (round: number, prepared: Prepared, reply: Reply) => Promise<RoundResult<Finished>>;
  readonly finishTurn: (result?: { readonly value: Finished }) => Result | Promise<Result>;
};

export async function runUnifiedAgentLoop<Prepared, Context, Reply, Finished, Result>(
  loop: AgentLoop<Prepared, Context, Reply, Finished, Result>,
): Promise<Result> {
  for (let round = 0; round < loop.maxRounds; round++) {
    const prepared = await loop.prepareRound(round);
    const context = await loop.transformContext(prepared);
    const reply = await loop.streamModel(round, prepared, context);
    const outcome = await loop.executeToolBatch(round, prepared, reply);
    if (outcome.done) return loop.finishTurn(outcome);
  }
  return loop.finishTurn();
}

type ToolAccess = 'read' | 'serial' | readonly string[];

/** Keep read/write barriers and append results in provider order. */
export async function executeToolBatch<Call, Result>(calls: readonly Call[], options: {
  readonly access: (call: Call) => ToolAccess;
  readonly readLimit?: number;
  readonly legacyReadOrder?: boolean;
  readonly execute: (call: Call, index: number, priorRead?: Promise<unknown>) => Promise<Result>;
  readonly append: (call: Call, result: Result) => void;
}) {
  const access = calls.map(options.access);
  for (let start = 0; start < calls.length;) {
    let end = start + 1;
    const first = access[start]!;
    if (first === 'read') {
      const limit = Math.min(start + (options.readLimit ?? calls.length), calls.length);
      while (end < limit && access[end] === 'read') end++;
    } else if (typeof first !== 'string' && first.length) {
      while (end < calls.length && typeof access[end] !== 'string' && access[end]!.length) end++;
    }

    let priorRead: Promise<unknown> = Promise.resolve();
    const tails = new Map<string, Promise<Result>>();
    const settled = await Promise.allSettled(calls.slice(start, end).map(async (call, offset) => {
      const index = start + offset;
      if (first === 'read' && !(options.legacyReadOrder && end === start + 1)) {
        const previous = priorRead;
        const run = options.execute(call, index, previous);
        priorRead = options.legacyReadOrder ? run.then(async result => {
          await previous;
          return result;
        }) : Promise.all([previous, run]);
        void priorRead.catch(() => {});
        return options.legacyReadOrder ? priorRead as Promise<Result> : run;
      }
      const keys = access[index]!;
      if (typeof keys === 'string' || !keys.length) return options.execute(call, index);
      const run = Promise.all(keys.map(key => tails.get(key))).then(() => options.execute(call, index));
      for (const key of keys) tails.set(key, run);
      return run;
    }));
    if (!options.legacyReadOrder) {
      const failure = settled.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
    for (const [offset, result] of settled.entries()) {
      if (result.status === 'rejected') throw result.reason;
      options.append(calls[start + offset]!, result.value);
    }
    start = end;
  }
}
