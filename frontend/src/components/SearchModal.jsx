import { useState, useEffect, useRef, useMemo } from 'react';
import { searchIMDb } from '../api';
import { track } from '../analytics';
import { getRecent, addRecent, removeRecent, clearRecent } from '../recentSearches';
import MovieList from './MovieList';

const TYPE_LABEL = { movie: 'movies', series: 'series', anime: 'anime' };

function SearchModal({
  contentType = 'movie',
  favorites, watchlist, ratings,
  onToggleFav, onToggleWatch, onRate, onWatch, onSelect, isLoggedIn, onClose,
}) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState(null);
  const [loading, setLoading] = useState(false);
  const [placeholderIdx, setPlaceholderIdx] = useState(0);
  // As recentes são do separador onde se está: quem abre a pesquisa nos Filmes
  // não quer ver o que pesquisou em Anime.
  const [recent, setRecent] = useState(() => getRecent(contentType));
  const timer = useRef(null);

  const placeholders = useMemo(() => [
    'Search "Inception"...',
    'Search "Breaking Bad"...',
    'Search "The Dark Knight"...',
    'Search "Stranger Things"...',
    'Search "Attack on Titan"...',
    'Search "Oppenheimer"...',
    'Search "The Office"...',
    'Search "Interstellar"...',
  ], []);

  useEffect(() => {
    const id = setInterval(() => setPlaceholderIdx(i => (i + 1) % placeholders.length), 3000);
    return () => clearInterval(id);
  }, [placeholders]);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = '';
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  // A pesquisa é registada ao fechar, e não a cada tecla: assim o painel não
  // fica cheio de prefixos ("in", "inc", "incep"). Fica no desmontar para
  // apanhar as quatro formas de sair (Escape, fundo, botão, escolher um
  // resultado) sem repetir código em cada uma.
  // Pela mesma razão, a pesquisa só entra nas recentes aqui: guardá-la a cada
  // tecla enchia a lista de prefixos ("in", "inc", "incep").
  const finalRef = useRef({ query: '', results: null });
  finalRef.current = { query, results, contentType };
  useEffect(() => () => {
    const { query: q0, results: r, contentType: ct } = finalRef.current;
    const q = q0.trim();
    if (q.length < 2) return;
    track('search', { query: q, meta: { results: r?.length ?? 0 } });
    addRecent(ct, q, r?.length ?? 0);
  }, []);

  const runSearch = async (value) => {
    try {
      const data = await searchIMDb(value, 24);
      setResults(data.results || []);
    } catch {
      setResults([]);
    } finally {
      setLoading(false);
    }
  };

  const handleChange = (value) => {
    setQuery(value);
    if (timer.current) clearTimeout(timer.current);
    if (value.trim().length < 2) {
      setResults(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    timer.current = setTimeout(() => runSearch(value.trim()), 350);
  };

  // Clicar numa recente é uma escolha, não é escrever: pesquisa já, sem esperar
  // o intervalo que existe para não disparar a cada tecla.
  const handleRecent = (value) => {
    if (timer.current) clearTimeout(timer.current);
    setQuery(value);
    setLoading(true);
    runSearch(value);
  };

  const handleRemoveRecent = (e, value) => {
    e.stopPropagation();
    removeRecent(contentType, value);
    setRecent(getRecent(contentType));
  };

  const handleClearRecent = () => {
    clearRecent(contentType);
    setRecent([]);
  };

  const handleSelect = (movie) => {
    track('search_select', { query: query.trim(), imdb_id: movie.imdb_id, title: movie.title });
    onSelect(movie);
    onClose();
  };



  const listProps = {
    favorites, watchlist, ratings,
    onToggleFav, onToggleWatch, onRate, onWatch,
    onSelect: handleSelect, isLoggedIn,
  };

  const typed = query.trim().length >= 2;

  return (
    <div className="modal-overlay search-overlay" onClick={onClose}>
      <div className="search-modal" onClick={e => e.stopPropagation()}>
        <div className="search-modal-bar">
          <svg className="search-modal-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          <input
            type="text"
            className="search-modal-input"
            placeholder={placeholders[placeholderIdx]}
            value={query}
            onChange={e => handleChange(e.target.value)}
            autoFocus
          />
          {loading && <div className="loading-spinner small" />}
          <button className="search-modal-close" onClick={onClose} aria-label="Close">✕</button>
        </div>

        {!typed ? (
          recent.length > 0 ? (
            <div className="search-recent">
              <div className="search-recent-head">
                <span>Recent in {TYPE_LABEL[contentType] || contentType}</span>
                <button className="search-recent-clear" onClick={handleClearRecent}>Clear</button>
              </div>
              <ul className="search-recent-list">
                {recent.map(item => (
                  <li key={item.query}>
                    <button className="search-recent-item" onClick={() => handleRecent(item.query)}>
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/>
                      </svg>
                      <span className="search-recent-q">{item.query}</span>
                      {item.results > 0 && (
                        <span className="search-recent-n">{item.results}</span>
                      )}
                      <span
                        className="search-recent-x"
                        role="button"
                        tabIndex={0}
                        aria-label={`Remove ${item.query}`}
                        onClick={e => handleRemoveRecent(e, item.query)}
                        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') handleRemoveRecent(e, item.query); }}
                      >✕</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <div className="search-modal-hint">
              Search any movie, series or anime by name.
            </div>
          )
        ) : loading && results === null ? (
          <div className="search-modal-status"><div className="loading-spinner" /></div>
        ) : results && results.length > 0 ? (
          <div className="search-modal-body">
            <div className="search-modal-count">
              {results.length} result{results.length !== 1 ? 's' : ''} on IMDb
            </div>
            <MovieList movies={results} {...listProps} />
          </div>
        ) : results !== null ? (
          <div className="search-modal-empty">No results for “{query.trim()}”.</div>
        ) : null}
      </div>
    </div>
  );
}

export default SearchModal;
