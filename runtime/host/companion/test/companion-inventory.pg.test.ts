import { verifyCompanionInventory } from './fixtures/companion-inventory.ts';
import { studioPgTest } from './fixtures/studio-pg.ts';

studioPgTest('MAN-271 分科清单与教学上下文对同一批跨月题源一致复验', verifyCompanionInventory);
