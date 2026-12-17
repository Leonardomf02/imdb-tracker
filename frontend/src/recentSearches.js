// Últimas pesquisas, guardadas por tipo de conteúdo: quem está nos Filmes não
// quer ver o que pesquisou em Anime. A lista vive só neste browser — não há
// nada disto no servidor.

const KEY = 'recent_searches';
const MAX = 8;

function readAll() {
  try {
    const raw = localStorage.getItem(KEY);
    const all = raw ? JSON.parse(raw) : {};
    return all && typeof all === 'object' ? all : {};
  } catch {
    return {};
  }
}

function writeAll(all) {
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {}
}

export function getRecent(contentType) {
  const list = readAll()[contentType];
  return Array.isArray(list) ? list : [];
}

export function addRecent(contentType, query, results) {
  const q = (query || '').trim();
  if (q.length < 2) return;
  const all = readAll();
  const list = Array.isArray(all[contentType]) ? all[contentType] : [];
  // Pesquisar a mesma coisa outra vez sobe-a ao topo em vez de a duplicar.
  const without = list.filter(item => item.query.toLowerCase() !== q.toLowerCase());
  all[contentType] = [{ query: q, results, at: Date.now() }, ...without].slice(0, MAX);
  writeAll(all);
}

export function removeRecent(contentType, query) {
  const all = readAll();
  const list = Array.isArray(all[contentType]) ? all[contentType] : [];
  all[contentType] = list.filter(item => item.query !== query);
  writeAll(all);
}

export function clearRecent(contentType) {
  const all = readAll();
  delete all[contentType];
  writeAll(all);
}
