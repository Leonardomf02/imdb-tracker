import { useState, useEffect, useMemo } from 'react';
import { getRecommendations } from '../api';
import MovieList from './MovieList';

function RecommendPanel({ contentType, isLoggedIn, favorites, watchlist, ratings, onToggleFav, onToggleWatch, onRate, onWatch, onClose }) {
  const [query, setQuery] = useState('');
  const [placeholderIdx, setPlaceholderIdx] = useState(0);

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
  const [batches, setBatches] = useState([]);        // [{recommendations, reason, based_on, sources}]
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [mode, setMode] = useState('query');          // 'query' | 'taste'
  const [lastQuery, setLastQuery] = useState('');
  const [lastMode, setLastMode] = useState('query');

  // Collect all imdb_ids from all batches to exclude on "generate more"
  const allExcludeIds = batches.flatMap(b => b.recommendations.map(r => r.imdb_id));

  // IDs the user already saved — hide from results
  const savedIds = new Set([...favorites, ...watchlist, ...Object.keys(ratings)]);

  const handleSearch = async (q, m, isMore = false) => {
    const searchQuery = m === 'taste' ? '' : q;
    if (m === 'query' && !searchQuery.trim()) return;

    if (isMore) {
      setLoadingMore(true);
    } else {
      setLoading(true);
      setBatches([]);
    }
    setError('');

    try {
      const excludeIds = isMore ? allExcludeIds : [];
      const data = await getRecommendations(searchQuery, contentType, 20, excludeIds);

      if (!data.recommendations?.length && data.reason) {
        setError(data.reason);
      } else if (isMore) {
        setBatches(prev => [...prev, data]);
      } else {
        setBatches([data]);
      }
      setLastQuery(searchQuery);
      setLastMode(m);
    } catch (err) {
      setError('Failed to get recommendations');
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    handleSearch(query, mode);
  };

  const handleTasteClick = () => {
    setMode('taste');
    handleSearch('', 'taste');
  };

  const handleGenerateMore = () => {
    handleSearch(lastQuery, lastMode, true);
  };

  const contentLabel = contentType === 'movie' ? 'movies' : contentType === 'series' ? 'series' : 'anime';
  const hasBatches = batches.length > 0;
  const firstBatch = hasBatches ? batches[0] : null;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="recommend-panel" onClick={e => e.stopPropagation()}>
        <div className="recommend-header">
          <div className="recommend-title">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z"/></svg>
            <span>Recommendations</span>
          </div>
          <button className="modal-close" onClick={onClose}>✕</button>
        </div>

        <div className="recommend-modes">
          <button className={`recommend-mode ${mode === 'query' ? 'active' : ''}`} onClick={() => setMode('query')}>
            Custom Search
          </button>
          <button className={`recommend-mode ${mode === 'taste' ? 'active' : ''}`} onClick={handleTasteClick}>
            Based on My Taste
          </button>
        </div>

        {mode === 'query' && (
          <form className="recommend-form" onSubmit={handleSubmit}>
            <input
              type="text"
              className="recommend-input"
              placeholder={placeholders[placeholderIdx]}
              value={query}
              onChange={e => setQuery(e.target.value)}
              autoFocus
            />
            <button type="submit" className="recommend-submit" disabled={loading || !query.trim()}>
              {loading ? 'Finding...' : `Find ${contentLabel}`}
            </button>
          </form>
        )}

        {mode === 'taste' && !hasBatches && !loading && (
          <div className="recommend-empty">
            {isLoggedIn
              ? 'Analyzing your favorites, watchlist and ratings...'
              : 'Sign in and add favorites or ratings to get personalized recommendations.'}
          </div>
        )}

        {error && <div className="recommend-error">{error}</div>}

        {loading && (
          <div className="recommend-loading">
            <div className="loading-spinner" />
          </div>
        )}

        {hasBatches && !loading && (
          <div className="recommend-results">
            {/* Header info from first batch */}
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

            {/* Render each batch */}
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
                    <MovieList
                      movies={filtered}
                      favorites={favorites}
                      watchlist={watchlist}
                      ratings={ratings}
                      onToggleFav={onToggleFav}
                      onToggleWatch={onToggleWatch}
                      onRate={onRate}
                      onWatch={onWatch}
                      isLoggedIn={isLoggedIn}
                    />
                  </div>
                ) : (
                  <div className="recommend-empty">
                    No more recommendations found.
                  </div>
                )}
              </div>
              );
            })}

            {/* Generate More button */}
            <div className="recommend-more-wrapper">
              <button
                className="recommend-more-btn"
                onClick={handleGenerateMore}
                disabled={loadingMore}
              >
                {loadingMore ? (
                  <>
                    <div className="loading-spinner small" />
                    Generating...
                  </>
                ) : (
                  <>✦ Generate More</>
                )}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default RecommendPanel;
