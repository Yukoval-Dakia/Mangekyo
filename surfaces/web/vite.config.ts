import { defineConfig } from 'vite';
import { createHash } from 'node:crypto';

// Only shipped application assets go into the offline shell. API responses have their own access rules.
export default defineConfig({
  build: {
    rollupOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react', test: /[\\/]node_modules[\\/](?:\.pnpm[\\/])?(?:react|react-dom|scheduler)(?:@[^/]+)?[\\/]/, priority: 100 },
            { name: 'math-markdown', test: /[\\/](?:katex|react-markdown|remark-[^/]+|rehype-[^/]+|unified|micromark[^/]*|mdast-[^/]+|hast-[^/]+|vfile[^/]*|property-information|decode-named-character-reference|estree-util-is-identifier-name)[\\/]/, priority: 90 },
            { name: 'kernel', test: /[\\/]kernel[\\/]dist[\\/]/, priority: 80 },
            { name: 'math', test: /[\\/]src[\\/]math-text\.tsx$/, priority: 70 },
            { name: 'message', test: /[\\/]src[\\/]message\.tsx$/, priority: 70 },
            { name: 'study-tools', test: /[\\/]src[\\/]study-tools\.tsx$/, priority: 70 },
            { name: 'classroom-session', test: /[\\/]src[\\/]demo\.tsx$/, priority: 70 },
            { name: 'classroom-print', test: /[\\/]src[\\/]classroom-print\.tsx$/, priority: 70 },
            { name: 'classroom-turns', test: /[\\/]src[\\/]classroom-turns\.tsx$/, priority: 70 },
            { name: 'classroom-start', test: /[\\/]src[\\/]classroom-start\.tsx$/, priority: 70 },
            { name: 'today', test: /[\\/]src[\\/]today-v2[\\/]/, priority: 60 },
            { name: 'workbook', test: /[\\/]src[\\/]workbook-v2[\\/]/, priority: 60 },
            { name: 'materials', test: /[\\/]src[\\/](?:materials-v2[\\/]|materials-page\.tsx$)/, priority: 60 },
            { name: 'learner', test: /[\\/]src[\\/](?:me-v2[\\/]|memory-overview[\\/])/, priority: 60 },
            { name: 'textbook', test: /[\\/]src[\\/]textbook[\\/]/, priority: 60 },
            { name: 'onboarding', test: /[\\/]src[\\/]onboarding[\\/]/, priority: 60 },
            { name: 'presentation', test: /[\\/]src[\\/]presentation[\\/]/, priority: 60 },
            { name: 'classroom-core', test: /[\\/]src[\\/]classroom/, priority: 60 },
            { name: 'companion', test: /[\\/]src[\\/]companion/, priority: 60 },
            { name: 'settings', test: /[\\/]src[\\/](?:settings|notion-settings)/, priority: 60 },
            { name: 'workspace', test: /[\\/]src[\\/](?:intake|today-pack\.tsx)/, priority: 60 },
            { name: 'vendor', test: /[\\/]node_modules[\\/]/, priority: 1 },
          ],
        },
      },
    },
  },
  plugins: [{
    name: 'offline-shell',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const assets = Object.keys(bundle).filter(path => path === 'index.html' || /\.(?:js|css)$/.test(path)).map(path => '/'+path);
      const version = createHash('sha256').update(assets.join('|')).digest('hex').slice(0,16);
      this.emitFile({type:'asset',fileName:'offline-shell.js',source:`
const name = 'mangekyo-shell-${version}';
const assets = ${JSON.stringify(assets)};
self.addEventListener('install', event => event.waitUntil(caches.open(name).then(cache => cache.addAll(assets))));
self.addEventListener('activate', event => event.waitUntil((async () => {
  const keys = await caches.keys();
  await Promise.all(keys.filter(key => key.startsWith('mangekyo-shell-') && key !== name).map(key => caches.delete(key)));
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== 'GET' || url.pathname.startsWith('/api/')) return;
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(async () => (await caches.open(name)).match('/index.html')));
  } else if (assets.includes(url.pathname)) {
    event.respondWith(caches.open(name).then(async cache => (await cache.match(url.pathname)) || fetch(event.request)));
  }
});
`});
    },
  }],
});
