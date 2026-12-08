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
            { name: 'katex', test: /[\\/]node_modules[\\/](?:\.pnpm[\\/])?katex(?:@[^/]+)?[\\/]/, priority: 95 },
            { name: 'markdown', test: /[\\/]node_modules[\\/](?:\.pnpm[\\/])?(?:react-markdown|remark-[^/]+|rehype-[^/]+|unified|micromark[^/]*|mdast-[^/]+|hast-[^/]+|vfile[^/]*|property-information|decode-named-character-reference|estree-util-is-identifier-name)(?:@[^/]+)?[\\/]/, priority: 90,
            },
            { name: 'vendor', test: /[\\/]node_modules[\\/]/, priority: 1 },
          ],
        },
      },
    },
  },
  plugins: [{
    name: 'enforce-web-boundary',
    buildEnd() {
      for (const id of this.getModuleIds()) {
        const normalized = id.replaceAll('\\', '/');
        if (
          normalized.includes('__vite-browser-external') ||
          normalized.startsWith('node:') ||
          /\/kernel\/(?:dist|src)\/(?!(?:presentation-contract|answer-control-view|sse-parser)\.(?:ts|js)$)/.test(normalized)
        ) {
          const info = this.getModuleInfo(id);
          const importers = [...(info?.importers ?? []), ...(info?.dynamicImporters ?? [])].join(', ');
          this.error(`Web bundle boundary violation: "${id}" must not enter client bundle (imported by: ${importers || 'unknown'})`);
        }
      }
    },
  }, {
    name: 'offline-shell',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const assets = Object.keys(bundle)
        .filter(path => path === 'index.html' || /\.(?:js|css|woff2)$/.test(path))
        .map(path => '/' + path);
      const katexFonts = assets.filter(path => /\/KaTeX_[^/]+\.woff2$/.test(path));
      const precacheSet = new Set<string>(['/index.html', ...katexFonts]);
      const visited = new Set<string>();
      const visitChunk = (fileName: string) => {
        if (visited.has(fileName)) return;
        visited.add(fileName);
        const item = bundle[fileName];
        if (!item || item.type !== 'chunk') return;
        precacheSet.add('/' + item.fileName);
        for (const css of item.viteMetadata?.importedCss ?? []) precacheSet.add('/' + css);
        for (const dep of item.imports) visitChunk(dep);
      };
      for (const item of Object.values(bundle)) {
        if (item.type === 'chunk' && item.isEntry) visitChunk(item.fileName);
      }
      const precacheAssets = [...precacheSet].sort();
      const version = createHash('sha256').update(assets.join('|')).digest('hex').slice(0, 16);
      this.emitFile({type:'asset',fileName:'offline-shell.js',source:`
const name = 'mangekyo-shell-${version}';
const precacheAssets = ${JSON.stringify(precacheAssets)};
const assets = ${JSON.stringify(assets)};
self.addEventListener('install', event => event.waitUntil(caches.open(name).then(cache => cache.addAll(precacheAssets))));
self.addEventListener('activate', event => event.waitUntil((async () => {
  const keys = await caches.keys();
  await Promise.all(keys.filter(key => key.startsWith('mangekyo-shell-') && key !== name).map(key => caches.delete(key)));
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (
    url.origin !== self.location.origin ||
    event.request.method !== 'GET' ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/sandbox/')
  ) return;
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(async () => (await caches.open(name)).match('/index.html')));
  } else if (assets.includes(url.pathname)) {
    event.respondWith(caches.open(name).then(async cache => {
      const cached = await cache.match(url.pathname);
      if (cached) return cached;
      const response = await fetch(event.request);
      if (response.ok) void cache.put(url.pathname, response.clone());
      return response;
    }));
  }
});
`,
        });
    },
  },
    {
      name: 'verify-css-layer-order',
      enforce: 'post',
      generateBundle(_options, bundle) {
        const htmlAsset = bundle['index.html'];
        if (!htmlAsset || htmlAsset.type !== 'asset') {
          this.error('Missing index.html asset in bundle; cannot verify CSS @layer cascade order.');
          return;
        }
        const html = typeof htmlAsset.source === 'string' ? htmlAsset.source : Buffer.from(htmlAsset.source).toString('utf8');
        const layerOrder = ['reset', 'tokens', 'primitives', 'shell', 'surfaces', 'overrides'].join('\\s*,\\s*');
        const layerRe = new RegExp(`<style\\b[^>]*>[^<]*@layer\\s+${layerOrder}\\s*;[^<]*<\\/style>`, 'i');
        const layerIndex = html.search(layerRe);
        const firstStylesheet = html.search(/<link\b[^>]*rel=["']stylesheet["']/i);
        const headEnd = html.indexOf('</head>');
        if (layerIndex < 0) {
          this.error('CSS @layer invariant failed: index.html is missing the 6-layer cascade order <style> block.');
        } else if (headEnd >= 0 && layerIndex > headEnd) {
          this.error('CSS @layer invariant failed: layer order declaration must be inside <head>.');
        } else if (firstStylesheet >= 0 && layerIndex > firstStylesheet) {
          this.error('CSS @layer invariant failed: layer order declaration must precede the first stylesheet link.');
        }
      },
    },
  ],
});
