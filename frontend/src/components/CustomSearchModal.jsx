import { useState, useEffect, useMemo } from 'react';
import { getRecommendations } from '../api';
import MovieList from './MovieList';

function CustomSearchModal({
  contentType, isLoggedIn, favorites, watchlist, ratings,
  onToggleFav, onToggleWatch, onRate, onWatch, onSelect, onClose,
}) {
  const [query, setQuery] = useState('');
  const [placeholderIdx, setPlaceholderIdx] = useState(0);
  const [batches, setBatches] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [lastQuery, setLastQuery] = useState('');

  const placeholders = useMemo(() => [
    'e.g. "The Girl Next Door and American Pie"',
    'e.g. "dark thriller like Se7en"',
    'e.g. "comedy romance 2000s"',
    'e.g. "movies like Interstellar"',
    'e.g. "horror supernatural Japanese"',
    'e.g. "heist movies like Ocean\'s Eleven"',
    'e.g. "sci-fi mind-bending like Inception"',
    'e.g. "feel-good adventure like Up"',
    'e.g. "crime drama like Breaking Bad"',
    'e.g. "animated films like Spider-Verse"',
  ], []);

  useEffect(() => {
    const interval = setInterval(() => {
      setPlaceholderIdx(i => (i + 1) % placeholders.length);
    }, 3000);
    return () => clearInterval(interval);
  }, [placeholders]);

  useEffect(() => {
    const handleKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', handleKey);
    return () => {
      document.body.style.overflow = '';
      window.removeEventListener('keydown', handleKey);
    };
  }, [onClose]);

  const allExcludeIds = batches.flatMap(b => b.recommendations.map(r => r.imdb_id));
  const savedIds = new Set([...favorites, ...watchlist, ...Object.keys(ratings)]);

  const runSearch = async (q, isMore = false) => {
    if (!q.trim()) return;
    if (isMore) setLoadingMore(true);
    else { setLoading(true); setBatches([]); }
    setError('');
    try {
      const excludeIds = isMore ? allExcludeIds : [];
      const data = await getRecommendations(q, contentType, 20, excludeIds);
      if (!data.recommendations?.length && data.reason) setError(data.reason);
      else if (isMore) setBatches(prev => [...prev, data]);
      else setBatches([data]);
      setLastQuery(q);
    } catch {
      setError('Failed to get recommendations');
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  };

  const handleSubmit = (e) => { e.preventDefault(); runSearch(query); };

  const contentLabel = contentType === 'movie' ? 'movies' : contentType === 'series' ? 'series' : 'anime';
  const hasBatches = batches.length > 0;
  const firstBatch = hasBatches ? batches[0] : null;

  const listProps = {
    favorites, watchlist, ratings,
    onToggleFav, onToggleWatch, onRate, onWatch, onSelect,
    isLoggedIn,
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className={`custom-search-modal ${hasBatches ? 'expanded' : ''}`} onClick={e => e.stopPropagation()}>
        <div className="custom-search-head">
          <div className="custom-search-title">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <div>
              <h3>Custom Search</h3>
              <p className="custom-search-sub">Describe a vibe, a mood, or a mix of titles — I'll find matching {contentLabel}.</p>
            </div>
          </div>
          <button className="custom-search-close" onClick={onClose}>✕</button>
        </div>

        <form className="custom-search-form" onSubmit={handleSubmit}>
          <input
            type="text"
            className="custom-search-input"
            placeholder={placeholders[placeholderIdx]}
            value={query}
            onChange={e => setQuery(e.target.value)}
            autoFocus
          />
          <button type="submit" className="custom-search-go" disabled={loading || !query.trim()}>
            {loading ? 'Finding...' : `Find ${contentLabel}`}
          </button>
        </form>

        <div className="custom-search-body">
          {error && <div className="recommend-error">{error}</div>}

          {loading && (
            <div className="recommend-loading"><div className="loading-spinner" /></div>
          )}

          {!hasBatches && !loading && !error && (
            <div className="custom-search-hint">
              <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              <span>Describe what you feel like watching and I'll find matches.</span>
            </div>
          )}

          {hasBatches && !loading && (
            <div className="custom-search-results">
              {firstBatch.based_on && firstBatch.based_on.length > 0 && (
                <div className="recommend-reason">
                  <span className="reason-label">{firstBatch.reason}</span>
                  <div className="reason-tags">
                    {firstBatch.based_on.map(b => (
                      <span key={b.imdb_id} className="reason-tag">{b.title}</span>
                    ))}
                  </div>
                </div>
              )}
              {firstBatch.reason && firstBatch.based_on?.length === 0 && (
                <div className="recommend-reason">
                  <span className="reason-label">{firstBatch.reason}</span>
                </div>
              )}

              {batches.map((batch, idx) => {
                const filtered = batch.recommendations.filter(r => !savedIds.has(r.imdb_id));
                return (
                  <div key={idx} className="recommend-batch">
                    {idx > 0 && (
                      <div className="batch-divider">
                        <span className="batch-label">More suggestions #{idx + 1}</span>
                      </div>
                    )}
                    {filtered.length > 0 ? (
                      <div className="recommend-grid">
                        <MovieList movies={filtered} {...listProps} />
                      </div>
                    ) : (
                      <div className="recommend-empty">No more recommendations found.</div>
                    )}
                  </div>
                );
              })}

              <div className="recommend-more-wrapper">
                <button
                  className="recommend-more-btn"
                  onClick={() => runSearch(lastQuery, true)}
                  disabled={loadingMore}
                >
                  {loadingMore ? (
                    <><div className="loading-spinner small" />Generating...</>
                  ) : (
                    <>✦ Generate More</>
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default CustomSearchModal;
