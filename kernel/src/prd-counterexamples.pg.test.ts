import { it } from 'vitest';
import { testDatabaseUrl } from '../test/learner-database.ts';
import { raceCorrectionAndAcceptance, withPrdKernel } from '../test/prd-counterexamples.ts';

it.skipIf(!testDatabaseUrl).each(['corrected', 'accepted'] as const)('PRD §9.2 serializes candidate versus correction (%s first)', first =>
  withPrdKernel(context => raceCorrectionAndAcceptance(context, first), { postgres: true }));
