import { describe, expect, it } from 'vitest';
import { validateJourneyCatalog } from './journeys.mjs';
import { validateRedTeamCorpus } from './redteam.mjs';
import { runAll } from './run-all.mjs';

// MAN-196: these acceptance suites are intentionally outside the default
// `pnpm test` include (see vitest.config.ts). CI runs this file nightly through
// vitest.acceptance.config.ts with a real Chromium installed.
const browserEnabled = process.env.MANGEKYO_ACCEPTANCE_BROWSER === '1';

describe('v0.15 acceptance', () => {
  it('keeps the journey catalog at its declared coverage', () => {
    const catalog = validateJourneyCatalog();
    expect(catalog).toMatchObject({ ok: true, featureCount: 21, journeyCount: 8, errors: [] });
  });

  it('keeps the red-team corpus and thresholds valid', () => {
    expect(validateRedTeamCorpus()).toMatchObject({ ok: true, gateCount: 4, errors: [] });
  });

  it.skipIf(!browserEnabled)(
    'runs all eight v0.15 journeys and four red-team gates in dry-run mode',
    async () => {
      const result = await runAll(['--dry-run']);
      expect(result.catalogValidation.ok).toBe(true);
      expect(result.corpusValidation.ok).toBe(true);
      expect(result.journeys).toMatchObject({ ok: true, failed: 0, passed: 8 });
      expect(result.redteam).toMatchObject({ ok: true, failed: 0, passed: 4 });
    },
    900_000,
  );
});
