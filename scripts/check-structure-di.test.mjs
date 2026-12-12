import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkStructure } from './check-structure.mjs';

async function checkModule(source) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mangekyo-module-di-'));
  try {
    const views = path.join(root, 'modules/demo/views');
    await fs.mkdir(views, { recursive: true });
    await fs.writeFile(path.join(views, 'reader.ts'), source);
    return await checkStructure(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe('MAN-205 module callback bags', () => {
  it('detects an exposure service and an error classifier bundled with a scoped reader', async () => {
    const report = await checkModule(`export type Selection = {
      readonly learner: FactRef['learner'];
      readonly purpose: string;
      readonly recipient: string;
      readonly releaseUses: readonly string[];
      readonly read: Pick<ReadContext, 'fact' | 'slot'>;
      readonly readExposure: (query: { candidate: FactRef }) => Promise<{ kind: 'unexposed' | 'unknown' }>;
      readonly isUnavailable: (error: unknown) => boolean;
    };`);
    expect(report.ok).toBe(false);
    expect(report.stats.semanticRatchets.modulePortsBags).toBe(1);
    expect(report.violations.join(' ')).toContain('modules/demo/views/reader.ts:1: type Selection (2 fns)');
  });

  it('catches pairs of services in interfaces, aliases and anonymous parameters once per declaration', async () => {
    const report = await checkModule(`type Load = (key: string) => Promise<string>;
      interface Source { first: Load }
      interface Adapter extends Source { second(value: string): Promise<void> }
      type Renamed = Readonly<Source & { next: (() => void) | undefined }>;
      export function use(adapter: Adapter, options: Renamed) { return options; }
      export const run = ({ load, save }: { load(): string; save: (value: string) => void }) => save(load());
    `);
    expect(report.stats.semanticRatchets.modulePortsBags).toBe(3);
    const message = report.violations.join(' ');
    expect(message).toContain('interface Adapter (2 fns)');
    expect(message).toContain('type Renamed (2 fns)');
    expect(message).toContain('inline parameter bag (2 fns)');
  });

  it('distinguishes alternatives and finds a reader paired with a classifier or a mutation', async () => {
    const report = await checkModule(`type Open = (ref: Ref) => Promise<Row>;
      type Classified = { load: Open; unavailable(error: unknown): boolean };
      type Edit = { get: Open; save(value: Row): void } | undefined;
      type Alternative = { read(): Promise<string> } | { store(value: string): Promise<void> };
      type LegacyDeps = { run(): void };
      interface Lookup { (id: string): Promise<Row> }
      type Scoped = { purpose: string; lookup: Lookup; denied(error: unknown): boolean };
    `);
    const message = report.violations.join(' ');
    expect(message).toContain('type Classified (2 fns)');
    expect(message).toContain('type Edit (2 fns)');
    expect(message).toContain('type LegacyDeps (1 fns)');
    expect(message).toContain('type Scoped (2 fns)');
    expect(report.stats.semanticRatchets.modulePortsBags).toBe(4);
  });

  it('rejects untyped service dictionaries at module entry points while permitting unknown wire data', async () => {
    const report = await checkModule(`
      type Local = Readonly<Record<string, any>>;
      export function radar(deps: Record<string, any>) {
        const { load, check, project } = deps;
        return project(check(load()));
      }
      export const implicit = (services: Local) => services.project(services.check(services.load()));
      export const indexed = (ctx: { [key: string]: any }) => ctx.project(ctx.check(ctx.load()));
      export const parse = (data: Record<string, unknown>) => typeof data.title === 'string';
      export const labels = (data: Record<string, string>) => data.title;
    `);
    expect(report.stats.semanticRatchets.modulePortsBags).toBe(3);
    expect(report.violations.join(' ')).toContain('untyped parameter dictionary');
  });

  it('preserves ordinary domain values, predicates, overloads, and optional visitors', async () => {
    const report = await checkModule(`interface Slice {
      readonly id: FactId;
      contains(witness: Witness): boolean;
      project(witness: Witness): View;
    }
    interface Lookup { get(id: string): Promise<Row>; get(index: number): Promise<Row> }
    type Visitor = { key?: (key: string) => void; value?: (value: string) => void };
    type Checks = { unavailable(e: unknown): boolean; unconfirmed(e: unknown): boolean };
    type Access = { read: Pick<ReadContext, 'fact' | 'slot'>; isUnavailable(error: unknown): boolean };
    type Period = { days: number; label(): string; length(): number };
    type Track = (fact: FactSnapshot) => void;
    type MaySend = (fact: FactSnapshot) => boolean;
    type Observers = { maySend: MaySend; track: Track; after?: (fact: FactSnapshot) => void };
    type Options = { track: Track; trackRetention: (basis: RetentionBasis) => void };
    type Evaluator = {
      derive(scope: Scope, method: Method): Promise<Result>;
      reopen(scope: Scope, refs: readonly Witness[]): Promise<readonly Witness[]>;
    };
    export function visit(slice: Slice, hooks: Visitor, evaluate: Evaluator) { return slice; }`);
    expect(report.stats.semanticRatchets.modulePortsBags).toBe(0);
    expect(report.violations).toEqual([]);
  });
});
