/* Service worker do CineSpot.
 *
 * Sem lista de ficheiros a pré-carregar: o que entra em cache é o que a app for
 * pedindo. A razão é a armadilha clássica das PWA — um index.html guardado em
 * cache aponta para ficheiros /assets/<hash>.js que deixam de existir na versão
 * seguinte, e a app abre em branco para sempre. Aqui:
 *
 *   - navegação (abrir a app)  → rede primeiro, cache só se a rede falhar
 *   - /assets/<hash>.<ext>     → cache primeiro (o nome muda a cada build,
 *                                logo o que está em cache nunca está errado)
 *   - ícones, splash, fontes   → cache e revalidação em segundo plano
 *   - /api/...                 → nunca em cache (dados e sessões)
 *
 * Mudar CACHE_VERSION deita fora tudo o que cá está na activação seguinte.
 */

const CACHE_VERSION = 'v1';
const SHELL_CACHE = `cinespot-shell-${CACHE_VERSION}`;
const ASSET_CACHE = `cinespot-assets-${CACHE_VERSION}`;
const ASSET_LIMIT = 160;

const OFFLINE_URL = '/offline.html';
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) =>
      // se um destes falhar (rede a meio), a instalação não pode falhar toda
      Promise.allSettled([
        cache.add(new Request('/', { cache: 'reload' })),
        cache.add(new Request(OFFLINE_URL, { cache: 'reload' })),
      ]),
    ),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keep = [SHELL_CACHE, ASSET_CACHE];
      const names = await caches.keys();
      await Promise.all(names.filter((n) => !keep.includes(n)).map((n) => caches.delete(n)));
      await self.clients.claim();
    })(),
  );
});

// A app pede a troca quando a pessoa carrega em "Atualizar" no aviso de versão nova.
self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

// Uma resposta HTML guardada debaixo do URL de um .js parte a app de forma
// irrecuperável — e é exactamente o que o fallback SPA do backend devolve
// quando o ficheiro já não existe. Por isso confirma-se o tipo antes de
// guardar, pela extensão do URL e não só pelo destino do pedido: um fetch()
// feito por código não traz destino nenhum.
const EXPECTED = {
  js: 'javascript', mjs: 'javascript', css: 'css', json: 'json', webmanifest: 'json',
  svg: 'svg', png: 'image/', jpg: 'image/', jpeg: 'image/', webp: 'image/', avif: 'image/',
  ico: 'image/', gif: 'image/', woff: 'font', woff2: 'font', ttf: 'font',
};

function typeMatches(request, response) {
  const type = (response.headers.get('content-type') || '').toLowerCase();

  // só uma navegação pode ser HTML; nos outros pedidos é sinal de fallback SPA
  if (type.includes('text/html')) return request.mode === 'navigate';

  const ext = new URL(request.url).pathname.split('.').pop().toLowerCase();
  const expected = EXPECTED[ext] || {
    script: 'javascript', style: 'css', font: 'font', image: 'image/',
  }[request.destination];

  if (!expected) return true;
  if (expected === 'font') return type.includes('font') || type.includes('octet-stream');
  return type.includes(expected);
}

function cacheable(request, response) {
  return response && response.ok && response.type !== 'opaque' && typeMatches(request, response);
}

async function trim(cacheName, limit) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length <= limit) return;
  await Promise.all(keys.slice(0, keys.length - limit).map((k) => cache.delete(k)));
}

async function networkFirstNavigation(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await fetch(request);
    if (cacheable(request, response)) cache.put('/', response.clone());
    return response;
  } catch {
    return (await cache.match('/')) || (await cache.match(OFFLINE_URL)) || Response.error();
  }
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (cacheable(request, response)) {
    await cache.put(request, response.clone());
    trim(cacheName, ASSET_LIMIT);
  }
  return response;
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  const network = fetch(request)
    .then((response) => {
      if (cacheable(request, response)) cache.put(request, response.clone());
      return response;
    })
    .catch(() => hit || Response.error());
  return hit || network;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const sameOrigin = url.origin === self.location.origin;

  // fontes do Google: servem a app inteira, vale a pena tê-las offline
  if (!sameOrigin) {
    if (FONT_HOSTS.includes(url.hostname)) {
      event.respondWith(
        url.hostname === 'fonts.gstatic.com'
          ? cacheFirst(request, ASSET_CACHE)
          : staleWhileRevalidate(request, ASSET_CACHE),
      );
    }
    return; // tudo o resto (TMDB, servidores de streaming) passa ao lado
  }

  // API, documentação do FastAPI e afins: sempre da rede
  if (url.pathname.startsWith('/api/') || url.pathname === '/docs' || url.pathname === '/openapi.json') {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(cacheFirst(request, ASSET_CACHE));
    return;
  }

  if (/^\/(icons|splash)\//.test(url.pathname) || /\.(svg|png|ico|webmanifest)$/.test(url.pathname)) {
    event.respondWith(staleWhileRevalidate(request, ASSET_CACHE));
  }
});
