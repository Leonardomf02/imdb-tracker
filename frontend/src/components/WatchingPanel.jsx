import { useState, useEffect, useCallback } from 'react';
import { fetchWatching, removeWatching } from '../api';

function formatHours(hours) {
  if (!hours) return '0h';
  if (hours < 1) return `${Math.round(hours * 60)}m`;
  const h = Math.floor(hours);
  const m = Math.round((hours - h) * 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}

function WatchingPanel({ contentType, onWatch, onSelect }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchWatching();
      setItems(data.items || []);
    } catch {
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const handleRemove = async (imdbId) => {
    setItems(prev => prev.filter(m => m.imdb_id !== imdbId));
    try { await removeWatching(imdbId); } catch {}
    load();
  };

  const typeFiltered = items.filter(m => m.content_type === contentType);
  const inProgress = typeFiltered.filter(m => m.status !== 'finished');
  const finished = typeFiltered.filter(m => m.status === 'finished');

  const stats = {
    total_hours: typeFiltered.reduce((sum, m) => sum + (m.seconds_watched || 0), 0) / 3600,
    in_progress: inProgress.length,
    finished: finished.length,
  };

  return (
    <div className="watching-section">
      {!loading && typeFiltered.length > 0 && (
        <div className="watch-stats">
          <div className="watch-stat">
            <span className="watch-stat-value">{formatHours(stats.total_hours)}</span>
            <span className="watch-stat-label">watched</span>
          </div>
          <div className="watch-stat">
            <span className="watch-stat-value">{stats.in_progress}</span>
            <span className="watch-stat-label">in progress</span>
          </div>
          <div className="watch-stat">
            <span className="watch-stat-value">{stats.finished}</span>
            <span className="watch-stat-label">finished</span>
          </div>
        </div>
      )}

      {loading ? (
        <div className="recommend-loading"><div className="loading-spinner" /></div>
      ) : typeFiltered.length === 0 ? (
        <div className="recommend-empty">Nothing here yet — hit play on a title and it'll show up.</div>
      ) : (
        <>
          {inProgress.length > 0 && (
            <>
              <h2 className="section-title">Continue Watching</h2>
              <div className="card-grid">
                {inProgress.map(item => (
                  <WatchingCard key={item.imdb_id} item={item} onWatch={onWatch} onSelect={onSelect} onRemove={handleRemove} />
                ))}
              </div>
            </>
          )}
          {finished.length > 0 && (
            <>
              <h2 className="section-title" style={{ marginTop: '1.5rem' }}>Finished</h2>
              <div className="card-grid">
                {finished.map(item => (
                  <WatchingCard key={item.imdb_id} item={item} onWatch={onWatch} onSelect={onSelect} onRemove={handleRemove} />
                ))}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

function WatchingCard({ item, onWatch, onSelect, onRemove }) {
  const posterUrl = item.poster_url
    ? item.poster_url.replace(/\._V1_.*/, '._V1_QL75_UX400_.jpg')
    : null;

  const pct = item.duration_sec > 0
    ? Math.min(100, Math.round((item.position_sec / item.duration_sec) * 100))
    : 0;
  const isSeries = item.content_type === 'series' || item.content_type === 'anime';

  return (
    <div className="movie-card">
      <div
        className="movie-card-poster"
        role="button"
        tabIndex={0}
        onClick={() => onSelect?.(item)}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect?.(item); } }}
      >
        {posterUrl ? (
          <img src={posterUrl} alt={item.title} loading="lazy" />
        ) : (
          <div className="movie-card-no-poster"><span>{(item.title || '?').charAt(0)}</span></div>
        )}
        <div className="movie-card-overlay" />

        <button
          type="button"
          className="movie-card-play"
          onClick={(e) => { e.stopPropagation(); onWatch?.(item); }}
          aria-label={`Resume ${item.title}`}
          title="Resume"
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>
        </button>

        <button
          type="button"
          className="watching-remove"
          onClick={(e) => { e.stopPropagation(); onRemove?.(item.imdb_id); }}
          aria-label="Remove"
          title="Remove"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>

        {isSeries && item.season != null && item.episode != null && (
          <div className="movie-card-rank">S{item.season} · E{item.episode}</div>
        )}

        <div className="movie-card-bottom">
          <div className="movie-card-title">{item.title}</div>
          <div className="movie-card-meta">
            {item.year && <span>{item.year}</span>}
            {item.status === 'finished' && <><span className="sep">·</span><span>✓ Finished</span></>}
          </div>
        </div>
      </div>

      <div className="watch-progress-bar">
        <div className="watch-progress-fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export default WatchingPanel;
