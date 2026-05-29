const API_BASE = (import.meta.env.VITE_API_URL || 'http://localhost:8000') + '/api';

function authHeaders() {
  const token = localStorage.getItem('token');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function fetchMovies(sortBy = 'biggest_gainers', limit = 5000, contentType = 'movie', maxRank = 1000) {
  const res = await fetch(`${API_BASE}/movies?sort_by=${sortBy}&limit=${limit}&content_type=${contentType}&max_rank=${maxRank}`);
  if (!res.ok) throw new Error('Failed to fetch movies');
  return res.json();
}

export async function triggerScrape(contentType = 'movie') {
  const res = await fetch(`${API_BASE}/scrape?content_type=${contentType}`, { method: 'POST' });
  if (!res.ok) throw new Error('Failed to trigger scrape');
  return res.json();
}

// ─── Auth ───────────────────────────────────────────────────────

export async function register(username, password) {
  const res = await fetch(`${API_BASE}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'Registration failed');
  }
  const data = await res.json();
  localStorage.setItem('token', data.token);
  return data;
}

export async function login(username, password) {
  const res = await fetch(`${API_BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'Login failed');
  }
  const data = await res.json();
  localStorage.setItem('token', data.token);
  return data;
}

export function logout() {
  localStorage.removeItem('token');
}

export async function fetchMe() {
  const res = await fetch(`${API_BASE}/user/me`, { headers: authHeaders() });
  if (!res.ok) throw new Error('Not authenticated');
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
    body: JSON.stringify({ query, content_type: contentType, limit, exclude_ids: excludeIds }),
  });
  if (!res.ok) throw new Error('Failed to get recommendations');
  return res.json();
}

export async function searchIMDb(query, limit = 20) {
  const res = await fetch(`${API_BASE}/search?q=${encodeURIComponent(query)}&limit=${limit}`);
  if (!res.ok) throw new Error('Search failed');
  return res.json();
}

export async function lookupMoviesByIds(imdbIds) {
  const res = await fetch(`${API_BASE}/movies/lookup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imdb_ids: imdbIds }),
  });
  if (!res.ok) throw new Error('Lookup failed');
  return res.json();
}

export async function fetchForYou(contentType = 'movie', limit = 100) {
  const res = await fetch(`${API_BASE}/movies/for-you?content_type=${contentType}&limit=${limit}`, {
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

export async function getTmdbId(imdbId) {
  const res = await fetch(`${API_BASE}/tmdb-id/${imdbId}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'TMDB lookup failed');
  }
  return res.json();
}
