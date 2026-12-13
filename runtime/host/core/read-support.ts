import * as k from '@mangekyo/kernel';

export type FactReader = { fact(id: k.FactId, options: k.FactReadOptions): Promise<k.FactSnapshot> };

export const grantsPurpose = (purposes: readonly string[], use: string) => purposes.includes(use) || purposes.includes('all');

export const purposeAllows = grantsPurpose;

export const factReader = (tx: k.ReadTransaction, use: string, maySend?: (fact: k.FactSnapshot) => boolean): FactReader =>
  maySend ? k.createAuthorizedFactReader(tx, use, maySend) : k.createCommandReadContext(tx, use);

export function busFactReader(
  tx: k.ReadTransaction, purpose: string, maySend: (fact: k.FactSnapshot) => boolean = () => true,
): FactReader {
  const preset = 'fact';
  const scope = k.createBusScope(tx, {
    actor: 'learner', purpose, maySend, defaultPreset: preset,
    presets: new Map([[preset, (fact: k.FactSnapshot) => fact]]),
  });
  return {
    async fact(id, options) {
      const { items: [fact] } = await scope.resolve([{ id, ...options }], preset);
      if (!fact) throw new k.FactNotFoundError(id);
      return fact;
    },
  };
}

export function trySync<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

export async function manifestValidFor(  tx: k.ReadTransaction,
  manifest: k.Manifest,
  targetPurpose: string,
  requireCurrent = false,
) {
  const ok = (verdict: Awaited<ReturnType<typeof k.revalidateManifest>>) =>
    verdict.kind === 'valid' && (!requireCurrent || verdict.freshness === 'current');
  if (!ok(await k.revalidateManifest(tx, manifest))) return false;
  return manifest.purpose === targetPurpose || ok(await k.revalidateManifest(tx, manifest, targetPurpose));
}
