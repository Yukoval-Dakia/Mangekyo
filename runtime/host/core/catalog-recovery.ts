import { backfillCatalog, type Db, type LearnerId } from '@mangekyo/kernel/host-api';

// Erasure drops every shadow generation. Kick the same replay used on startup
// after the deletion has committed, without making the receipt wait on replay.
export function refreshCatalog(db: Db, scope: { learner: LearnerId }) {
  void backfillCatalog(db, scope).then(coverage => {
    const gaps = coverage?.filter(row => row.gaps);
    if (gaps?.length) console.warn('目录仍有未映射事实，保留账本复核。', gaps);
  }).catch(() => {
    console.warn('目录影子代尚未完成，继续使用原账本读取。');
  });
}
