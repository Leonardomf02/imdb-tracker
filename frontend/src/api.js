// `??` e não `||`: no build da NAS o backend serve o frontend, e VITE_API_URL=""
// significa "mesma origem" (→ /api). Com `||` a string vazia caía no localhost.
const API_BASE = (import.meta.env.VITE_API_URL ?? 'http://localhost:8000') + '/api';

export function getToken() {
  return localStorage.getItem('token') || sessionStorage.getItem('token');
}

// ─── Hide Bollywood / India ─────────────────────────────────────
// A single toggle persisted in localStorage (works logged in or not). When on,
// every title-listing call asks the backend to hide India-origin titles.

export function isHideBollywood() {
  return localStorage.getItem('hideBollywood') === '1';
}

export function setHideBollywood(on) {
  if (on) localStorage.setItem('hideBollywood', '1');
  else localStorage.removeItem('hideBollywood');
}

// ISO country codes to hide, as an array (for POST bodies) or CSV (for query strings).
function hideCountriesList() {
  return isHideBollywood() ? ['IN'] : [];
}
function hideCountriesParam() {
  return hideCountriesList().join(',');
}

function saveToken(token, remember) {
  // remember → persiste após fechar o browser; senão dura só a sessão
  localStorage.removeItem('token');
  sessionStorage.removeItem('token');
  (remember ? localStorage : sessionStorage).setItem('token', token);
}

// Mensagem legível de uma resposta de erro: o FastAPI manda `detail` como texto
// nos erros nossos e como lista de objectos nos de validação.
async function errorFrom(res, fallback) {
  const body = await res.json().catch(() => ({}));
  if (res.status === 429) return new Error(body.detail || 'Too many attempts. Try again in a few minutes.');
  const d = body.detail;
  if (typeof d === 'string') return new Error(d);
  return new Error(fallback);
}

function authHeaders() {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function fetchMovies(sortBy = 'biggest_gainers', limit = 5000, contentType = 'movie', maxRank = 1000) {
  const res = await fetch(`${API_BASE}/movies?sort_by=${sortBy}&limit=${limit}&content_type=${contentType}&max_rank=${maxRank}&hide_countries=${hideCountriesParam()}`);
  if (!res.ok) throw new Error('Failed to fetch movies');
  return res.json();
}

export async function triggerScrape(contentType = 'movie') {
  const res = await fetch(`${API_BASE}/scrape?content_type=${contentType}`, { method: 'POST', headers: authHeaders() });
  if (!res.ok) throw new Error('Failed to trigger scrape');
  return res.json();
}

// ─── Auth ───────────────────────────────────────────────────────

export async function register(username, password, remember = true) {
  const res = await fetch(`${API_BASE}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw await errorFrom(res, 'Registration failed');
  const data = await res.json();
  saveToken(data.token, remember);
  return data;
}

export async function login(username, password, remember = true) {
  const res = await fetch(`${API_BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw await errorFrom(res, 'Login failed');
  const data = await res.json();
  saveToken(data.token, remember);
  return data;
}

export function logout() {
  localStorage.removeItem('token');
  sessionStorage.removeItem('token');
}

export async function fetchMe() {
  let res;
  try {
    res = await fetch(`${API_BASE}/user/me`, { headers: authHeaders() });
  } catch {
    // Servidor indisponível / sem rede — NÃO é falha de autenticação,
    // o token continua válido. Sinaliza para não apagar a sessão.
    const err = new Error('Network error');
    err.isNetworkError = true;
    throw err;
  }
  // Só 401/403 significam token inválido ou expirado → sessão deve cair.
  if (res.status === 401 || res.status === 403) {
    const err = new Error('Not authenticated');
    err.isAuthError = true;
    throw err;
  }
  if (!res.ok) {
    const err = new Error('Server error');
    err.isNetworkError = true;
    throw err;
  }
  return res.json();
}

// ─── User actions ───────────────────────────────────────────────

export async function toggleFavorite(imdbId, isFav) {
  const res = await fetch(`${API_BASE}/user/favorites/${imdbId}`, {
    method: isFav ? 'DELETE' : 'POST',
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Failed');
  return res.json();
}

export async function toggleWatchlist(imdbId, inList) {
  const res = await fetch(`${API_BASE}/user/watchlist/${imdbId}`, {
    method: inList ? 'DELETE' : 'POST',
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Failed');
  return res.json();
}

export async function rateMovie(imdbId, score) {
  const res = await fetch(`${API_BASE}/user/ratings/${imdbId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ score }),
  });
  if (!res.ok) throw new Error('Failed');
  return res.json();
}

export async function removeRating(imdbId) {
  const res = await fetch(`${API_BASE}/user/ratings/${imdbId}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Failed');
  return res.json();
}

export async function getRecommendations(query = '', contentType = 'movie', limit = 20, excludeIds = []) {
  const res = await fetch(`${API_BASE}/recommendations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ query, content_type: contentType, limit, exclude_ids: excludeIds, hide_countries: hideCountriesList() }),
  });
  if (!res.ok) throw new Error('Failed to get recommendations');
  return res.json();
}

export async function searchIMDb(query, limit = 20) {
  const res = await fetch(`${API_BASE}/search?q=${encodeURIComponent(query)}&limit=${limit}&hide_countries=${hideCountriesParam()}`);
  if (!res.ok) throw new Error('Search failed');
  return res.json();
}

// O servidor aceita até 200 ids por pedido; listas maiores vão em partes.
const LOOKUP_CHUNK = 200;

export async function lookupMoviesByIds(imdbIds) {
  const movies = [];
  for (let i = 0; i < imdbIds.length; i += LOOKUP_CHUNK) {
    const res = await fetch(`${API_BASE}/movies/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imdb_ids: imdbIds.slice(i, i + LOOKUP_CHUNK) }),
    });
    if (!res.ok) throw new Error('Lookup failed');
    movies.push(...(await res.json()).movies);
  }
  return { movies };
}

export async function fetchBestRecent() {
  const res = await fetch(`${API_BASE}/best-recent?hide_countries=${hideCountriesParam()}`);
  if (!res.ok) throw new Error('Failed to fetch best recent movies');
  return res.json();
}

export async function fetchForYou(contentType = 'movie', limit = 100) {
  const res = await fetch(`${API_BASE}/movies/for-you?content_type=${contentType}&limit=${limit}&hide_countries=${hideCountriesParam()}`, {
    headers: authHeaders(),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'Failed to get recommendations');
  }
  return res.json();
}

export async function updatePreferences(genres, decades) {
  const res = await fetch(`${API_BASE}/user/preferences`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ genres, decades }),
  });
  if (!res.ok) throw new Error('Failed');
  return res.json();
}

export async function skipOnboarding() {
  const res = await fetch(`${API_BASE}/user/preferences/skip`, {
    method: 'POST',
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Failed');
  return res.json();
}

export async function getTitleDetails(imdbId) {
  const res = await fetch(`${API_BASE}/title/${imdbId}/details`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'Failed to load details');
  }
  return res.json();
}

// ─── Upcoming releases ──────────────────────────────────────────

export async function fetchUpcoming(contentType = 'movie') {
  const res = await fetch(`${API_BASE}/upcoming?content_type=${contentType}&hide_countries=${hideCountriesParam()}`, {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Failed to fetch upcoming');
  return res.json();
}

export async function pinUpcoming(imdbId, isPinned, contentType = 'movie') {
  const url = isPinned
    ? `${API_BASE}/user/upcoming/${imdbId}`
    : `${API_BASE}/user/upcoming/${imdbId}?content_type=${contentType}`;
  const res = await fetch(url, {
    method: isPinned ? 'DELETE' : 'POST',
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Failed');
  return res.json();
}

// ─── Currently watching ─────────────────────────────────────────

export async function saveWatchProgress(payload) {
  const res = await fetch(`${API_BASE}/user/watch-progress`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error('Failed');
  return res.json();
}

export async function fetchWatching() {
  const res = await fetch(`${API_BASE}/user/watching`, { headers: authHeaders() });
  if (!res.ok) throw new Error('Failed to fetch watching');
  return res.json();
}

export async function removeWatching(imdbId) {
  const res = await fetch(`${API_BASE}/user/watching/${imdbId}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Failed');
  return res.json();
}

export async function getTrailer(imdbId) {
  const res = await fetch(`${API_BASE}/title/${imdbId}/trailer`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'No trailer found');
  }
  return res.json();
}

// País para o "onde ver": o do idioma do browser (pt-PT → PT, en-GB → GB),
// Portugal quando o idioma não traz país (só "pt", só "en").
export function watchRegion() {
  for (const lang of navigator.languages || [navigator.language]) {
    const m = /^[a-z]{2,3}-([A-Z]{2})$/i.exec(lang || '');
    if (m) return m[1].toUpperCase();
  }
  return 'PT';
}

export async function getWatchProviders(imdbId, region = watchRegion()) {
  const res = await fetch(`${API_BASE}/title/${imdbId}/providers?region=${region}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'Watch providers lookup failed');
  }
  return res.json();
}

export async function getTmdbId(imdbId) {
  const res = await fetch(`${API_BASE}/tmdb-id/${imdbId}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'TMDB lookup failed');
  }
  return res.json();
}

// Os servidores de anime indexam por AniList, onde cada temporada é uma entrada
// própria com episódios a começar no 1 — daí a conversão ser feita no servidor.
// Devolve anilist_id null quando o título não está mapeado.
export async function getAnimeId(imdbId, season, episode) {
  const res = await fetch(`${API_BASE}/anime-id/${imdbId}?season=${season}&episode=${episode}`);
  if (!res.ok) throw new Error('Anime id lookup failed');
  return res.json();
}

export async function getTvSeasons(imdbId) {
  const res = await fetch(`${API_BASE}/tv/${imdbId}/seasons`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'Failed to load seasons');
  }
  return res.json();
}

export async function getTvEpisodes(imdbId, seasonNumber) {
  const res = await fetch(`${API_BASE}/tv/${imdbId}/season/${seasonNumber}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'Failed to load episodes');
  }
  return res.json();
}

// ─── Administração ──────────────────────────────────────────────

export async function fetchAdminStats(days = 30) {
  const res = await fetch(`${API_BASE}/admin/stats?days=${days}`, { headers: authHeaders() });
  if (!res.ok) throw await errorFrom(res, 'Failed to load stats');
  return res.json();
}

// Uma página das últimas acções; `before` é o id do último evento já mostrado.
export async function fetchAdminRecent(before = null, limit = 50) {
  const qs = before ? `?before=${before}&limit=${limit}` : `?limit=${limit}`;
  const res = await fetch(`${API_BASE}/admin/recent${qs}`, { headers: authHeaders() });
  if (!res.ok) throw await errorFrom(res, 'Failed to load activity');
  return res.json();
}

export async function deleteUserAccount(userId) {
  const res = await fetch(`${API_BASE}/admin/users/${userId}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  if (!res.ok) throw await errorFrom(res, 'Não foi possível apagar a conta');
  return res.json();
}
