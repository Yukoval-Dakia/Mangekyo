import { it } from 'vitest';

it('runs layered capture, paper return, external source, textbook and graph workflows through the command handler', { timeout: 45_000 }, async () => {
  await import('./capture-acceptance.mjs');
});
