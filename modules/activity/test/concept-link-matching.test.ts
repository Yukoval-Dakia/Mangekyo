import { expect, it } from 'vitest';
import { factId, learnerId, type ReadContext, type Revision, type Tick } from '@mangekyo/kernel';
import { matchConceptLinks } from '../views/concept-evidence.ts';

const id = factId('01ARZ3NDEKTSV4RRFFQ69G5FAW');
const source = { id, rev: 1 as Revision };
const link = (rev: number) => ({
  questionId: id, questionRev: rev as Revision, conceptId: factId('01ARZ3NDEKTSV4RRFFQ69G5FAX'),
  edgeRef: { id: factId('01ARZ3NDEKTSV4RRFFQ69G5FAY'), rev: 1 as Revision, type: 'edge' },
});

it('精确版本优先。仅扩权时证据沿输入顺序取首组，诊断取所有可核对版本', async () => {
  const denied = new Error('denied');
  const unavailable = (error: unknown) => error === denied;
  let hidden = false, edited = false, reads = 0;
  const read = {
    async fact(...[, options]: Parameters<ReadContext['fact']>) {
      reads++;
      const rev = options.mode === 'pinned' ? options.rev : 3 as Revision;
      if (hidden && rev === 2) throw denied;
      return {
        type: 'question', ref: { learner: learnerId('01ARZ3NDEKTSV4RRFFQ69G5FAV'), id, rev },
        accessEpoch: '3' as Tick, purpose: ['storage', 'teaching', 'review'].slice(0, rev),
        value: { text: edited && rev === 2 ? 'changed' : 'original' },
      };
    },
  };
  const links = [link(3), link(2)];
  const exact = matchConceptLinks(read, [...links, link(1)], unavailable);
  expect(await exact(source, 'all')).toEqual([link(1)]);
  expect(await exact(undefined)).toEqual([]);
  expect(reads).toBe(0);
  const match = matchConceptLinks(read, links, unavailable);
  expect(await match(source)).toEqual([link(3)]);
  expect(await match(source, 'all')).toEqual(links);
  hidden = true;
  expect(await match(source, 'all')).toEqual([]);
  hidden = false;
  edited = true;
  expect(await match(source)).toEqual([]);
});
