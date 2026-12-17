import { useState, useEffect, useCallback } from 'react';
import { fetchUpcoming, pinUpcoming } from '../api';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// release_date carries only the precision IMDb knows: "2026", "2026-06" or "2026-06-04".
function formatRelease(raw) {
  if (!raw) return 'TBA';
  const [y, m, d] = raw.split('-');
  if (d) return `${parseInt(d, 10)} ${MONTHS[parseInt(m, 10) - 1]} ${y}`;
  if (m) return `${MONTHS[parseInt(m, 10) - 1]} ${y}`;
  return y;
}

function UpcomingPanel({ contentType, isLoggedIn, hideBollywood, onSelect }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await fetchUpcoming(contentType);
      setItems(data.items || []);
    } catch {
      setError('Failed to load upcoming releases');
    } finally {
      setLoading(false);
    }
    // hideBollywood is read from localStorage inside fetchUpcoming; listing it
    // here re-runs the fetch when the toggle flips.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentType, hideBollywood]);

  useEffect(() => { load(); }, [load]);

  const handlePin = async (item) => {
    if (!isLoggedIn) return;
    const wasPinned = item.pinned;
    // optimistic toggle
    setItems(prev => prev.map(m => m.imdb_id === item.imdb_id ? { ...m, pinned: !wasPinned } : m));
    try {
      await pinUpcoming(item.imdb_id, wasPinned, contentType);
    } catch {
      setItems(prev => prev.map(m => m.imdb_id === item.imdb_id ? { ...m, pinned: wasPinned } : m));
    }
  };

  const saved = items.filter(i => i.pinned);
  const mine = items.filter(i => !i.pinned && i.from_list);
  const rest = items.filter(i => !i.pinned && !i.from_list);

  const renderGrid = (list) => (
    <div className="card-grid">
      {list.map(item => (
        <UpcomingCard
          key={item.imdb_id}
          item={item}
          isLoggedIn={isLoggedIn}
          onSelect={onSelect}
          onPin={handlePin}
        />
      ))}
    </div>
  );

  return (
    <div className="upcoming-section">
      <div className="upcoming-head">
        <h2 className="section-title">Coming Soon</h2>
        <span className="section-subtitle">Save the premieres you don't want to miss — they stay pinned on top</span>
      </div>

      {error && <div className="recommend-error">{error}</div>}

      {loading ? (
        <div className="recommend-loading"><div className="loading-spinner" /></div>
      ) : items.length === 0 ? (
        <div className="recommend-empty">No upcoming releases found right now.</div>
      ) : (
        <>
          {saved.length > 0 && (
            <div className="upcoming-group">
              <h3 className="upcoming-group-title">★ Saved premieres</h3>
              {renderGrid(saved)}
            </div>
          )}
          {mine.length > 0 && (
            <div className="upcoming-group">
              <h3 className="upcoming-group-title">From your list</h3>
              {renderGrid(mine)}
            </div>
          )}
          {rest.length > 0 && (
            <div className="upcoming-group">
              {(saved.length > 0 || mine.length > 0) && (
                <h3 className="upcoming-group-title">Most anticipated</h3>
              )}
              {renderGrid(rest)}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function UpcomingCard({ item, isLoggedIn, onSelect, onPin }) {
  const posterUrl = item.poster_url
    ? item.poster_url.replace(/\._V1_.*/, '._V1_QL75_UX400_.jpg')
    : null;

  return (
    <div className={`movie-card ${item.pinned ? 'pinned' : ''}`}>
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
          <div className="movie-card-no-poster"><span>{item.title.charAt(0)}</span></div>
        )}
        <div className="movie-card-overlay" />

        {isLoggedIn && (
          <button
            type="button"
            className={`upcoming-pin ${item.pinned ? 'active' : ''}`}
            onClick={(e) => { e.stopPropagation(); onPin(item); }}
            aria-label={item.pinned ? 'Unpin' : 'Pin to top'}
            title={item.pinned ? 'Unpin' : 'Pin to top'}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill={item.pinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 17v5"/><path d="M9 10.76V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v6.76a2 2 0 0 0 .59 1.42l1.12 1.12A2 2 0 0 1 18 14.7V16a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-1.3a2 2 0 0 1 .29-1.4l1.12-1.12A2 2 0 0 0 9 10.76z"/>
            </svg>
          </button>
        )}

        <div className="upcoming-date">{formatRelease(item.release_date)}</div>

        <div className="movie-card-bottom">
          <div className="movie-card-title">{item.title}</div>
          <div className="movie-card-meta">
            {item.genres && item.genres.length > 0 && <span>{item.genres.slice(0, 2).join(' · ')}</span>}
          </div>
        </div>
      </div>
    </div>
  );
}

export default UpcomingPanel;
