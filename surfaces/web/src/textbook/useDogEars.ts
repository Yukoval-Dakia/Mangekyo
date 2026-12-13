import { useRef, useState } from 'react';
import { api, ApiError, requestId } from '../api';
import { runOptimisticUndoAction } from '../ui/UndoToast.tsx';
import type { DogEarRef, Page } from './contract.ts';

type Receipt = { ref: DogEarRef; undo_token?: string };

export function useDogEars(page: Page | null, refresh: () => Promise<void>) {
  const locked = useRef(false);
  const [pending, setPending] = useState(false);

  async function change(blockId: string, current?: DogEarRef, token?: string) {
    if (!page || locked.current) throw new Error('正在保存折角，请稍候。');
    locked.current = true;
    setPending(true);
    try {
      const path = '/memory/preferences' + (current ? '/' + encodeURIComponent(current.id) : '');
      const body = current
        ? { action: 'retract', requestId: requestId(), expectedRev: current.rev, undo_token: token }
        : {
          requestId: requestId(), text: '教材折角留展', teach: false, research: false,
          scope: { activity: 'textbook-dog-ear', context: page.id, subject: blockId },
        };
      const receipt = await api<Receipt>(path, { method: 'POST', body });
      // 抚平后由宿主重新决定是否回厚，同时更新收薄计数。
      await refresh();
      return receipt;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) await refresh();
      throw error;
    } finally {
      locked.current = false;
      setPending(false);
    }
  }

  function toggle(blockId: string) {
    if (locked.current || !page) return;
    const refs = page.dogEaredMap;
    const current = refs && Object.hasOwn(refs, blockId) ? refs[blockId] : undefined;
    void runOptimisticUndoAction({
      pendingMessage: '正在保存折角…',
      successMessage: current ? '已抚平折角' : '已折角留展，下次打开保持展开',
      execute: () => change(blockId, current),
      ...(current ? {} : { getUndoToken: (receipt: Receipt) => receipt.undo_token }),
      onUndo: async (token, receipt) => {
        await change(blockId, current ? undefined : receipt.ref, token);
      },
    });
  }

  return { pending, toggle };
}
