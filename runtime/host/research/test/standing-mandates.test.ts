import { describe, expect, it } from 'vitest';
import { factId } from '../../../../kernel/src/host-api.ts';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openStandingMandates } from '../faculty-orchestrator.ts';

const fid = (tag: string) => factId(stableId('standing-mandates-test', tag));

describe('openStandingMandates', () => {
  it('MAN-73 surfaces active companion.claim directives inside openStandingMandates.read() while filtering forgotten/superseded ones', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const [companion] = await loadStudioTestModules('companion');
      const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
      const activeClaim = fid('rest-sat-active');
      const oldClaim = fid('rest-old');
      const forgotClaim = fid('rest-forgot');
      await write([
        {
          kind: 'create', id: oldClaim, factType: 'companion.claim', purpose: ['storage', 'teaching'],
          data: { version: 1, action: 'remember', category: 'preference', authority: 'directive', text: '旧规则：周日休息' },
        },
        {
          kind: 'create', id: activeClaim, factType: 'companion.claim', purpose: ['storage', 'teaching'],
          data: {
            version: 1, action: 'correct', category: 'refusal', authority: 'directive',
            text: '每周六彻底休息，不要排任何学习任务', supersedes: { id: oldClaim, rev: 1 },
          },
        },
        {
          kind: 'create', id: forgotClaim, factType: 'companion.claim', purpose: ['storage', 'teaching'],
          data: { version: 1, action: 'forget', category: 'preference', authority: 'directive', text: '已遗忘规则' },
        },
      ], 1);
      const rows = await openStandingMandates(db, companion).read();
      expect(rows.some(r => r.source === 'companion_directive' && r.directive.text === '每周六彻底休息，不要排任何学习任务')).toBe(true);
      expect(rows.some(r => r.directive.text === '旧规则：周日休息')).toBe(false);
      expect(rows.some(r => r.directive.text === '已遗忘规则')).toBe(false);
    }, { postgres: Boolean(testDatabaseUrl) });
  });
});
