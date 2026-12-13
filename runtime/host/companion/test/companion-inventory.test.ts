import { it } from 'vitest';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { studioLearner } from '../../core/identity.ts';
import { verifyCompanionInventory, verifyWorkbookSharing } from './fixtures/companion-inventory.ts';

it('MAN-271 复习索引、会话归属和分科错题均复验授权', { timeout: 30000 }, () =>
  withLearnerDatabase(studioLearner, verifyCompanionInventory, { postgres: false }));

it('MAN-319 练习授权、撤权和逐题归科', { timeout: 30000 }, () =>
  withLearnerDatabase(studioLearner, verifyWorkbookSharing, { postgres: false }));
