import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { createElement } from 'react';
import { InterleavedTurnBody } from '../../../surfaces/web/src/shell/CompanionThreadParts.tsx';
import { syncVisualModeFromServer } from '../../../surfaces/web/src/presentation/visual-mode.ts';
import { parseActivityEvent } from '../../../surfaces/web/src/stream-delta.ts';
import '../../../surfaces/web/src/styles/index.css';

const container = document.querySelector('main');
const root = createRoot(container);
function show(message, preview, streaming = true, mounts = []) {
  flushSync(() => root.render(createElement(InterleavedTurnBody, {
    message, streaming, live: streaming, mounts, applySnapshot: () => {}, previews: preview ? [preview] : [],
  })));
}
const leaked = () => /[`<>{}=]|mkx|viewBox|fallback|Stage|Slider|Derive|State|Formula|origin|Label|Stack|Split|Line|Metric/i
  .test(container.innerText);
window.checkCuts = prefixes => {
  let leaks = 0;
  let maxWidth = 0;
  for (const prefix of prefixes) {
    show(prefix);
    if (leaked()) leaks++;
    maxWidth = Math.max(maxWidth, document.documentElement.scrollWidth);
  }
  show(prefixes.at(-1), undefined, false);
  const split = document.querySelector('.mkx-Split');
  const columns = getComputedStyle(split).gridTemplateColumns.split(' ').length;
  maxWidth = Math.max(maxWidth, document.documentElement.scrollWidth, split.scrollWidth);
  if (split.children[1].getBoundingClientRect().top < split.children[0].getBoundingClientRect().bottom) {
    throw new Error('Controls are not stacked below the diagram');
  }
  return { cuts: prefixes.length, leaks, maxWidth, columns, lines: container.querySelectorAll('svg line').length };
};

window.checkSimple = markdown => {
  flushSync(() => syncVisualModeFromServer('simple'));
  show(markdown, undefined, false);
  return container.innerText.trim();
};

window.runTrial = mode => new Promise((resolve, reject) => {
  show('');
  const start = performance.now();
  let first, preview, message = '', done = false;
  const stream = new EventSource('/trial/' + mode);
  const timeout = setTimeout(() => fail('no visible diagram: ' + container.innerText), 15000);
  function clean() {
    clearTimeout(timeout);
    stream.close();
    window.removeEventListener('message', iframePaint);
  }
  function fail(reason) {
    clean();
    reject(new Error(reason));
  }
  function paint() {
    first ??= performance.now() - start;
    if (done) {
      clean();
      resolve(Math.round(first));
    }
  }
  function iframePaint(event) {
    if (event.source === container.querySelector('iframe')?.contentWindow && event.data === 'rod-painted') paint();
  }
  window.addEventListener('message', iframePaint);
  stream.onerror = () => fail('stream failed');
  stream.onmessage = event => {
    const data = JSON.parse(event.data);
    if (data.error) return fail(data.error);
    if (data.done) {
      const mounts = data.view ? [{
        view: data.view, version: 1, sessionId: 'bench', turnId: 'trial', mountId: 'rod', viewSeq: 1, stateRev: 0,
        unavailable: {}, saved: [], commandId: null, submitted: false, predicting: false, prediction: null,
      }] : [];
      show(message, undefined, false, mounts);
      done = true;
      stream.close();
      if (first) paint();
      return;
    }
    if (data.delta) message += data.delta;
    if (data.kind) preview = parseActivityEvent(event.data);
    show(message, preview);
    if (mode === 'mkx' && !first && container.querySelector('.mkx-Stage line')?.getBoundingClientRect().width) {
      requestAnimationFrame(() => requestAnimationFrame(paint));
    }
  };
});
