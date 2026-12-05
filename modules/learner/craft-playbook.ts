export const MAX_ACTIVE_CRAFT_ENTRIES = 12;
export const MIN_SCAR_WITNESSES = 2;
export const GRADUATION_MIN_DAYS = 28;
export const GRADUATION_MAX_DAYS = 42;
export const CRAFT_SLANG_TITLE_MAX_CHARS = 40;

const DAY_MS = 86_400_000;

export type CraftEntryStatus = 'active' | 'graduated' | 'retired' | 'merged';

export type CraftScarWitness = {
  readonly workRefId: string;
  readonly excerpt: string;
  readonly occurredAt: string;
  readonly href?: string;
};

export type CraftPlaybookEntry = {
  readonly id: string;
  readonly slangTitle: string;
  readonly triggerCue: string;
  readonly actionRule: string;
  readonly discipline?: string;
  readonly scarWitnessIds: readonly string[];
  readonly scarWitnesses: readonly CraftScarWitness[];
  readonly status: CraftEntryStatus;
  readonly createdAt: string;
  readonly lastErrorAt?: string;
  readonly graduatedAt?: string;
  readonly mergedIntoId?: string;
  readonly retiredReason?: string;
};

export type NewCraftEntryDraft = {
  readonly id: string;
  readonly slangTitle: string;
  readonly triggerCue: string;
  readonly actionRule: string;
  readonly discipline?: string;
  readonly scarWitnesses: readonly CraftScarWitness[];
};

export type CraftErrorEvent = {
  readonly entryId: string;
  readonly occurredAt: string;
  readonly outcome: 'error' | 'clean';
};

export type CraftPlaybookState = {
  readonly active: readonly CraftPlaybookEntry[];
  readonly graduated: readonly CraftPlaybookEntry[];
  readonly retired: readonly CraftPlaybookEntry[];
  readonly capReached: boolean;
  readonly limit: typeof MAX_ACTIVE_CRAFT_ENTRIES;
};

export type CraftPocketSheetItem = {
  readonly index: number;
  readonly id: string;
  readonly slangTitle: string;
  readonly triggerCue: string;
  readonly actionRule: string;
  readonly scarCount: number;
};

export type CraftPocketSheet = {
  readonly title: string;
  readonly generatedAt: string;
  readonly pageBudget: 1;
  readonly items: readonly CraftPocketSheetItem[];
};

export class CraftPlaybookCapError extends Error {
  readonly code = 'CRAFT_PLAYBOOK_CAP_REACHED' as const;
  readonly limit = MAX_ACTIVE_CRAFT_ENTRIES;
  readonly requiredAction = 'merge_or_retire' as const;
  readonly activeCount: number;
  readonly activeEntryIds: readonly string[];

  constructor(activeEntries: readonly CraftPlaybookEntry[]) {
    super(`我的手艺单已达上限 ${MAX_ACTIVE_CRAFT_ENTRIES} 条，新增前必须合并或退役一条旧手艺。`);
    this.name = 'CraftPlaybookCapError';
    this.activeCount = activeEntries.length;
    this.activeEntryIds = activeEntries.map(entry => entry.id);
  }
}

export type CraftValidationCode =
  | 'INVALID_SLANG_TITLE'
  | 'INVALID_ACTION_RULE'
  | 'INSUFFICIENT_SCAR_WITNESSES'
  | 'UNVERIFIED_SCAR_WITNESS'
  | 'TARGET_NOT_FOUND';

export class CraftPlaybookValidationError extends Error {
  readonly code: CraftValidationCode;

  constructor(code: CraftValidationCode, message: string) {
    super(message);
    this.name = 'CraftPlaybookValidationError';
    this.code = code;
  }
}

function dedupeScars(witnesses: readonly CraftScarWitness[]): readonly CraftScarWitness[] {
  const byRef = new Map<string, CraftScarWitness>();
  for (const witness of witnesses) {
    const refId = witness.workRefId.trim();
    const excerpt = witness.excerpt.trim();
    if (!refId || !excerpt) continue;
    if (!byRef.has(refId)) {
      byRef.set(refId, {
        workRefId: refId,
        excerpt,
        occurredAt: witness.occurredAt,
        ...(witness.href ? { href: witness.href } : {}),
      });
    }
  }
  return [...byRef.values()];
}

export function validateCraftEntryDraft(
  draft: NewCraftEntryDraft,
  verifiedPastWorkIds?: ReadonlySet<string>,
): {
  readonly id: string;
  readonly slangTitle: string;
  readonly triggerCue: string;
  readonly actionRule: string;
  readonly discipline?: string;
  readonly scarWitnesses: readonly CraftScarWitness[];
  readonly scarWitnessIds: readonly string[];
} {
  const slangTitle = draft.slangTitle.trim();
  if (!slangTitle || [...slangTitle].length > CRAFT_SLANG_TITLE_MAX_CHARS) {
    throw new CraftPlaybookValidationError(
      'INVALID_SLANG_TITLE',
      `手艺条目需使用本人顺口命名（1–${CRAFT_SLANG_TITLE_MAX_CHARS} 字）。`,
    );
  }
  const actionRule = draft.actionRule.trim();
  if (!actionRule) {
    throw new CraftPlaybookValidationError('INVALID_ACTION_RULE', '手艺条目必须包含可执行动作。');
  }
  const uniqueScars = dedupeScars(draft.scarWitnesses);
  if (uniqueScars.length < MIN_SCAR_WITNESSES) {
    throw new CraftPlaybookValidationError(
      'INSUFFICIENT_SCAR_WITNESSES',
      `每条手艺必须绑定至少 ${MIN_SCAR_WITNESSES} 条真实旧作伤疤见证。`,
    );
  }
  if (verifiedPastWorkIds) {
    const missing = uniqueScars.find(scar => !verifiedPastWorkIds.has(scar.workRefId));
    if (missing) {
      throw new CraftPlaybookValidationError(
        'UNVERIFIED_SCAR_WITNESS',
        `旧作见证 ${missing.workRefId} 未在真实学习记录中核验。`,
      );
    }
  }
  return {
    id: draft.id.trim(),
    slangTitle,
    triggerCue: draft.triggerCue.trim(),
    actionRule,
    ...(draft.discipline?.trim() ? { discipline: draft.discipline.trim() } : {}),
    scarWitnesses: uniqueScars,
    scarWitnessIds: uniqueScars.map(scar => scar.workRefId),
  };
}

export function addCraftPlaybookEntry(
  entries: readonly CraftPlaybookEntry[],
  draft: NewCraftEntryDraft,
  options: {
    readonly nowIso: string;
    readonly mergeIntoId?: string;
    readonly retireId?: string;
    readonly retireReason?: string;
    readonly verifiedPastWorkIds?: ReadonlySet<string>;
  },
): readonly CraftPlaybookEntry[] {
  const validated = validateCraftEntryDraft(draft, options.verifiedPastWorkIds);
  const active = entries.filter(entry => entry.status === 'active');

  if (options.mergeIntoId) {
    const target = entries.find(entry => entry.id === options.mergeIntoId && entry.status === 'active');
    if (!target) {
      throw new CraftPlaybookValidationError('TARGET_NOT_FOUND', `找不到可合并的在役手艺条目 ${options.mergeIntoId}。`);
    }
    const mergedScars = dedupeScars([...target.scarWitnesses, ...validated.scarWitnesses]);
    return entries.map(entry =>
      entry.id === target.id
        ? {
            ...entry,
            slangTitle: validated.slangTitle,
            triggerCue: validated.triggerCue || entry.triggerCue,
            actionRule: validated.actionRule,
            scarWitnesses: mergedScars,
            scarWitnessIds: mergedScars.map(scar => scar.workRefId),
          }
        : entry,
    );
  }

  let baseEntries = entries;
  if (active.length >= MAX_ACTIVE_CRAFT_ENTRIES) {
    if (!options.retireId) {
      throw new CraftPlaybookCapError(active);
    }
    const target = entries.find(entry => entry.id === options.retireId && entry.status === 'active');
    if (!target) {
      throw new CraftPlaybookValidationError('TARGET_NOT_FOUND', `找不到可退役的在役手艺条目 ${options.retireId}。`);
    }
    baseEntries = entries.map(entry =>
      entry.id === target.id
        ? {
            ...entry,
            status: 'retired' as const,
            retiredReason: options.retireReason ?? '为新手艺让位退役',
          }
        : entry,
    );
  }

  const latestScarAt = validated.scarWitnesses
    .map(scar => scar.occurredAt)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];

  const created: CraftPlaybookEntry = {
    id: validated.id,
    slangTitle: validated.slangTitle,
    triggerCue: validated.triggerCue,
    actionRule: validated.actionRule,
    ...(validated.discipline ? { discipline: validated.discipline } : {}),
    scarWitnessIds: validated.scarWitnessIds,
    scarWitnesses: validated.scarWitnesses,
    status: 'active',
    createdAt: options.nowIso,
    ...(latestScarAt ? { lastErrorAt: latestScarAt } : {}),
  };

  return [...baseEntries, created];
}

export function evaluateCraftGraduations(
  entries: readonly CraftPlaybookEntry[],
  errorHistory: readonly CraftErrorEvent[],
  nowIso: string,
  graduationDays = GRADUATION_MIN_DAYS,
): { readonly entries: readonly CraftPlaybookEntry[]; readonly newlyGraduatedIds: readonly string[] } {
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    return { entries, newlyGraduatedIds: [] };
  }
  const thresholdDays = Math.min(GRADUATION_MAX_DAYS, Math.max(GRADUATION_MIN_DAYS, Math.round(graduationDays)));
  const thresholdMs = thresholdDays * DAY_MS;

  const latestErrorByEntry = new Map<string, number>();
  for (const event of errorHistory) {
    if (event.outcome !== 'error') continue;
    const ts = Date.parse(event.occurredAt);
    if (!Number.isFinite(ts) || ts > nowMs) continue;
    const prev = latestErrorByEntry.get(event.entryId);
    if (prev === undefined || ts > prev) {
      latestErrorByEntry.set(event.entryId, ts);
    }
  }

  const newlyGraduatedIds: string[] = [];
  const nextEntries = entries.map(entry => {
    if (entry.status !== 'active') return entry;
    const recordedErrorMs = latestErrorByEntry.get(entry.id);
    const entryLastErrorMs = entry.lastErrorAt ? Date.parse(entry.lastErrorAt) : NaN;
    const createdMs = Date.parse(entry.createdAt);
    const baselineMs = Number.isFinite(recordedErrorMs)
      ? recordedErrorMs!
      : Number.isFinite(entryLastErrorMs)
        ? entryLastErrorMs
        : createdMs;
    if (!Number.isFinite(baselineMs)) return entry;
    if (nowMs - baselineMs >= thresholdMs) {
      newlyGraduatedIds.push(entry.id);
      return {
        ...entry,
        status: 'graduated' as const,
        graduatedAt: nowIso,
      };
    }
    return entry;
  });

  return { entries: nextEntries, newlyGraduatedIds };
}

export function partitionCraftPlaybook(entries: readonly CraftPlaybookEntry[]): CraftPlaybookState {
  const active = entries.filter(entry => entry.status === 'active');
  const graduated = entries.filter(entry => entry.status === 'graduated');
  const retired = entries.filter(entry => entry.status === 'retired' || entry.status === 'merged');
  return {
    active,
    graduated,
    retired,
    capReached: active.length >= MAX_ACTIVE_CRAFT_ENTRIES,
    limit: MAX_ACTIVE_CRAFT_ENTRIES,
  };
}

export function buildCraftPocketSheet(
  entries: readonly CraftPlaybookEntry[],
  nowIso: string,
  title = '我的手艺单 · 考前 1 页口袋单',
): CraftPocketSheet {
  const active = entries.filter(entry => entry.status === 'active').slice(0, MAX_ACTIVE_CRAFT_ENTRIES);
  return {
    title,
    generatedAt: nowIso,
    pageBudget: 1,
    items: active.map((entry, idx) => ({
      index: idx + 1,
      id: entry.id,
      slangTitle: entry.slangTitle,
      triggerCue: entry.triggerCue,
      actionRule: entry.actionRule,
      scarCount: entry.scarWitnessIds.length,
    })),
  };
}
