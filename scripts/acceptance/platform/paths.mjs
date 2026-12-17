import { spawn, execFileSync } from 'node:child_process';
import { createPythonDeriverHost } from '../../../executors/python-deriver/host.ts';
import { openWorkbook } from '../../../runtime/host/classroom-workbook/workbook.ts';
import { openMemorize } from '../../../runtime/host/classroom-workbook/memorize.ts';
import { openWorkspaceAccess } from '../../../runtime/host/companion/workspace-access.ts';
import { createStudioCommandHooks } from '../../../runtime/host/core/command-hooks.ts';
import { openStudioExternalSourceHost } from '../../../runtime/host/core/external-source-host.ts';
import { openIqdb } from '../../../runtime/host/knowledge/iqdb.ts';
import { openOrganizer } from '../../../runtime/host/knowledge/organizer.ts';
import { openTextbook } from '../../../runtime/host/knowledge/textbook.ts';
import { previewLearnerContext, assembleTeachingContext } from '../../../runtime/host/knowledge/learner-context.ts';
import { createStudioPreSubmitAuthority } from '../../../runtime/host/research/faculty-signals.ts';
import { openTransparency } from '../../../runtime/host/research/transparency.ts';
import { asOf, scope, id } from './profile.mjs';

export function pythonMeter() {
  const children = new Set();
  let lost = false;
  const host = createPythonDeriverHost({
    spawnProcess(command, args) {
      const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'], env: {} });
      children.add(child);
      child.once('exit', () => { lost = true; });
      return child;
    },
  });
  function cpu() {
    if (lost) return null;
    let ms = 0;
    for (const child of children) {
      const raw = execFileSync('ps', ['-p', String(child.pid), '-o', 'time='], { encoding: 'utf8' }).trim();
      const seconds = raw.split(':').reduce((total, value) => total * 60 + Number(value), 0);
      if (!Number.isFinite(seconds)) return null;
      ms += seconds * 1000;
    }
    return ms;
  }
  return { host, cpu };
}

export function paths(db, [activity, content, plan, capture], python, real) {
  const hooks = createStudioCommandHooks();
  const workbook = openWorkbook(db, activity, { preSubmit: createStudioPreSubmitAuthority(db) });
  const iqdb = openIqdb(db, false, workbook.issueBank, content, hooks, activity, capture);
  const organizer = openOrganizer(db, activity, plan, hooks, undefined, async () => true, () => asOf, python);
  const transparency = openTransparency(db, { python, backtrace: () => async () => null });
  const books = openTextbook(db, content, hooks);
  const external = openStudioExternalSourceHost(db, capture);
  const workspace = openWorkspaceAccess(db, activity, content, capture, plan);
  const memorize = openMemorize(db, hooks, python);
  const params = new URLSearchParams({ timeZone: 'Asia/Tokyo' });
  const anchors = real ?? { concept: id('concept', 1), paper: id('paper'), deck: id('deck') };
  let version = 1;
  let sheet;
  const rows = {
    today: () => organizer.today(params),
    'memory/overview': () => transparency.memoryOverview(params),
    'pre-submit-pitfalls': () => workbook.preSubmitPitfalls(anchors.paper),
    'textbooks?shelf=1': () => books.list({ ...scope, shelf: true }),
    neighborhood: () => workspace.list(new URLSearchParams({ conceptId: anchors.concept, hops: '1', direction: 'both' })),
    external: () => external.settings('notion', 'localhost'),
    'memorize/session': () => memorize.session(params),
    'context-preview': () => previewLearnerContext(db, 'copilot'),
    'pocket-cheatsheet': async () => {
      sheet = (await organizer.pocketCheatsheet(params)).data;
      return sheet;
    },
    'iqdb/questions': () => iqdb.questions(),
    'memorize/deck': () => memorize.session(new URLSearchParams({ deck: anchors.deck })),
    'memorize/today': () => memorize.session(new URLSearchParams({ plan: 'today' })),
    'learner-context': () => db.snapshot(scope, tx =>
      assembleTeachingContext(tx, 'copilot', () => true, { anchorIds: [anchors.concept] })),
    'workspace/access': () => workspace.list(new URLSearchParams({ limit: '40' })),
  };
  if (!real) {
    rows.setTeaching = async () => {
      const result = await iqdb.setTeaching(id('q', 0), {
        expectedRev: version, allowed: version % 2 === 1, requestId: id('grant', version),
      });
      if (!result.changed || result.rev !== version + 1) throw Error('missing grant revision');
      version = result.rev;
      return result;
    };
    rows.reconcile = async i => {
      const { version, generatedDate, timeZone, panels } = sheet;
      const item = panels.flatMap(p => p.items)[0];
      if (!item) throw Error('empty pocket card');
      return organizer.reconcilePocketCheatsheet({
        requestId: id('reconcile', i), version, generatedDate, timeZone, deletionWatermark: '0',
        marks: [{ code: item.code, topic: item.title, mark: 'checked' }],
      }, '0');
    };
  }
  return rows;
}
