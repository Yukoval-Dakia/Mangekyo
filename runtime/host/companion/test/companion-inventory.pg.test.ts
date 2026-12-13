import { verifyCompanionInventory, verifyWorkbookSharing } from './fixtures/companion-inventory.ts';
import { studioPgTest } from './fixtures/studio-pg.ts';

studioPgTest('MAN-271 分科清单与教学上下文对同一批跨月题源一致复验', verifyCompanionInventory);

studioPgTest('MAN-319 练习授权、撤权和逐题归科走同一数据库快照', verifyWorkbookSharing);
