import { useState, useEffect } from 'react';
import { getRecommendations, fetchForYou } from '../api';
import MovieList from './MovieList';
import CustomSearchModal from './CustomSearchModal';

const MODES = [
  { id: 'taste', label: 'Based on My Taste' },
  { id: 'preferences', label: 'Based on My Preferences' },
];

function RecommendPanel({
  contentType, isLoggedIn, hideBollywood, favorites, watchlist, ratings, userPreferences,
  onToggleFav, onToggleWatch, onRate, onWatch, onSelect, onEditPreferences,
}) {
  const [batches, setBatches] = useState([]);        // taste results
  const [prefMovies, setPrefMovies] = useState(null); // preference results
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [mode, setMode] = useState('taste');          // 'taste' | 'preferences'
  const [showSearch, setShowSearch] = useState(false);

  // IDs the user already saved — hide from results
  const savedIds = new Set([...favorites, ...watchlist, ...Object.keys(ratings)]);
  const allExcludeIds = batches.flatMap(b => b.recommendations.map(r => r.imdb_id));

  const prefMissing = !userPreferences ||
    (!userPreferences.genres?.length && !userPreferences.decades?.length);

  const loadTaste = async (isMore = false) => {
    if (isMore) setLoadingMore(true);
    else { setLoading(true); setBatches([]); }
    setError('');
    try {
      const excludeIds = isMore ? allExcludeIds : [];
      const data = await getRecommendations('', contentType, 20, excludeIds);
      if (!data.recommendations?.length && data.reason) setError(data.reason);
      else if (isMore) setBatches(prev => [...prev, data]);
      else setBatches([data]);
    } catch {
      setError('Failed to get recommendations');
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  };

  const loadPreferences = async () => {
    if (prefMissing) { setPrefMovies([]); return; }
    setLoading(true);
    setError('');
    try {
      const data = await fetchForYou(contentType, 100);
      const filtered = (data.movies || []).filter(m => !savedIds.has(m.imdb_id));
      setPrefMovies(filtered);
    } catch {
      setError('Failed to load preference-based recommendations');
      setPrefMovies([]);
    } finally {
      setLoading(false);
    }
  };

  // Auto-load when (re)entering a mode or switching content type.
  useEffect(() => {
    if (!isLoggedIn) return;
    if (mode === 'taste') loadTaste();
    else if (mode === 'preferences') loadPreferences();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, contentType, isLoggedIn, hideBollywood]);

  const hasBatches = batches.length > 0;
  const firstBatch = hasBatches ? batches[0] : null;

  const listProps = {
    favorites, watchlist, ratings,
    onToggleFav, onToggleWatch, onRate, onWatch, onSelect,
    isLoggedIn,
  };

  return (
    <div className="recommend-section">
      <div className="recommend-toolbar">
        <div className="recommend-modes">
          {MODES.map(m => (
            <button
              key={m.id}
              className={`recommend-mode ${mode === m.id ? 'active' : ''}`}
              onClick={() => setMode(m.id)}
            >
              {m.label}
            </button>
          ))}
        </div>
        <button className="recommend-search-btn" onClick={() => setShowSearch(true)}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          Custom Search
        </button>
      </div>

      {!isLoggedIn && (
        <div className="recommend-empty">
          Sign in and add favorites/ratings or set your preferences to get personalized recommendations.
        </div>
      )}

      {error && <div className="recommend-error">{error}</div>}

      {loading && (
        <div className="recommend-loading"><div className="loading-spinner" /></div>
      )}

      {/* ── PREFERENCES MODE ── */}
      {mode === 'preferences' && isLoggedIn && !loading && (
        prefMissing ? (
          <div className="recommend-empty">
            <p>Set your favourite genres and decades to get preference-based picks.</p>
            <button className="recommend-submit" onClick={onEditPreferences}>Set preferences</button>
          </div>
        ) : prefMovies && prefMovies.length > 0 ? (
          <div className="recommend-results">
            <div className="recommend-reason">
              <span className="reason-label">Based on your preferences</span>
              {userPreferences.genres?.length > 0 && (
                <div className="reason-tags">
                  {userPreferences.genres.map(g => <span key={g} className="reason-tag">{g}</span>)}
                </div>
              )}
            </div>
            <div className="recommend-grid">
              <MovieList movies={prefMovies} {...listProps} />
            </div>
            <div className="recommend-more-wrapper">
              <button className="recommend-more-btn" onClick={loadPreferences}>↻ Shuffle</button>
            </div>
          </div>
        ) : prefMovies ? (
          <div className="recommend-empty">No matches found for your preferences.</div>
        ) : null
      )}

      {/* ── TASTE MODE ── */}
      {mode === 'taste' && isLoggedIn && (
        <>
          {!hasBatches && !loading && !error && (
            <div className="recommend-empty">Analyzing your favorites, watchlist and ratings...</div>
          )}

          {hasBatches && !loading && (
            <div className="recommend-results">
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
                  onClick={() => loadTaste(true)}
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
        </>
      )}

      {showSearch && (
        <CustomSearchModal
          contentType={contentType}
          isLoggedIn={isLoggedIn}
          favorites={favorites}
          watchlist={watchlist}
          ratings={ratings}
          onToggleFav={onToggleFav}
          onToggleWatch={onToggleWatch}
          onRate={onRate}
          onWatch={onWatch}
          onSelect={onSelect}
          onClose={() => setShowSearch(false)}
        />
      )}
    </div>
  );
}

export default RecommendPanel;
