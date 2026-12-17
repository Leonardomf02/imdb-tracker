import { useState } from 'react';

function MovieList({ movies, favorites = [], watchlist = [], ratings = {}, onToggleFav, onToggleWatch, onRate, onWatch, onSelect, isLoggedIn }) {
  if (!movies || movies.length === 0) {
    return (
      <div className="loading">
        <span>No movies found in this tier</span>
      </div>
    );
  }

  return (
    <div className="card-grid">
      {movies.map((movie, idx) => (
        <MovieCard
          key={movie.imdb_id}
          movie={movie}
          index={idx}
          isFav={favorites.includes(movie.imdb_id)}
          inWatchlist={watchlist.includes(movie.imdb_id)}
          userRating={ratings[movie.imdb_id]}
          onToggleFav={onToggleFav}
          onToggleWatch={onToggleWatch}
          onRate={onRate}
          onWatch={onWatch}
          onSelect={onSelect}
          isLoggedIn={isLoggedIn}
        />
      ))}
    </div>
  );
}

function MovieCard({ movie, index, isFav, inWatchlist, userRating, onToggleFav, onToggleWatch, onRate, onWatch, onSelect, isLoggedIn }) {
  const [showRating, setShowRating] = useState(false);
  const change = movie.position_change;

  const formatChange = (n) => {
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
    return n.toLocaleString();
  };

  const posterUrl = movie.poster_url
    ? movie.poster_url.replace(/\._V1_.*/, '._V1_QL75_UX400_.jpg')
    : null;

  const handleWatchClick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    onWatch?.(movie);
  };

  const handleSelect = () => onSelect?.(movie);

  // Séries e anime ganham um atalho para a lista de episódios. Sem ele, o único
  // caminho era acertar no poster fora do botão de play, que fica mesmo no meio.
  const isSeries = movie.content_type === 'series' || movie.content_type === 'anime';

  return (
    <div className="movie-card">
      <div
        className="movie-card-poster"
        role="button"
        tabIndex={0}
        onClick={handleSelect}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSelect(); } }}
      >
        {posterUrl ? (
          <img src={posterUrl} alt={movie.title} loading="lazy" />
        ) : (
          <div className="movie-card-no-poster">
            <span>{movie.title.charAt(0)}</span>
          </div>
        )}
        <div className="movie-card-overlay" />

        {onWatch && (
          <button
            type="button"
            className="movie-card-play"
            onClick={handleWatchClick}
            aria-label={`Watch ${movie.title}`}
            title="Watch now"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
              <polygon points="6 4 20 12 6 20 6 4"/>
            </svg>
          </button>
        )}

        {/* Position change badge — only for trending data */}
        {change > 0 && (
          <div className="movie-card-change">
            <span className="arrow">▲</span>
            <span className="value">{formatChange(change)}</span>
          </div>
        )}

        {/* Match score badge — for recommendations */}
        {!change && movie.match_score != null && (
          <div className="movie-card-change match">
            <span className="value">{movie.match_score}%</span>
          </div>
        )}

        {/* Rank badge — popularity position within its content type when browsing,
            otherwise the title's global IMDb rank (favorites, search, recommendations) */}
        {(movie.type_rank ?? movie.current_rank) && (
          <div className="movie-card-rank">#{movie.type_rank ?? movie.current_rank}</div>
        )}

        {/* Bottom info over image */}
        <div className="movie-card-bottom">
          <div className="movie-card-title">{movie.title}</div>
          <div className="movie-card-meta">
            {movie.year && <><span>{movie.year}</span><span className="sep">·</span></>}
            {movie.rating && <><span>★ {movie.rating}</span></>}
            {movie.vote_count > 0 && <><span className="sep">·</span><span>{movie.vote_count >= 1000 ? (movie.vote_count / 1000).toFixed(0) + 'K' : movie.vote_count}</span></>}
            {movie.genres && movie.genres.length > 0 && (
              <><span className="sep">·</span><span>{movie.genres[0]}</span></>
            )}
          </div>
        </div>
      </div>

      {/* Action buttons */}
      <div className="card-actions">
        {onWatch && (
          <button
            className="card-action-btn active-watch-btn"
            onClick={() => onWatch(movie)}
            title="Watch now"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>
          </button>
        )}
        {isSeries && onSelect && (
          <button
            className="card-action-btn"
            onClick={handleSelect}
            title="Episódios"
            aria-label={`Episódios de ${movie.title}`}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" /><line x1="8" y1="18" x2="21" y2="18" />
              <line x1="3" y1="6" x2="3.01" y2="6" /><line x1="3" y1="12" x2="3.01" y2="12" /><line x1="3" y1="18" x2="3.01" y2="18" />
            </svg>
          </button>
        )}
        <button
          className={`card-action-btn ${isFav ? 'active-fav' : ''}`}
          onClick={() => onToggleFav?.(movie.imdb_id)}
          title={isFav ? 'Remove from favorites' : 'Add to favorites'}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill={isFav ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
        </button>
        <button
          className={`card-action-btn ${inWatchlist ? 'active-watch' : ''}`}
          onClick={() => onToggleWatch?.(movie.imdb_id)}
          title={inWatchlist ? 'Remove from watchlist' : 'Add to watchlist'}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill={inWatchlist ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>
        </button>
        <button
          className={`card-action-btn ${userRating !== undefined ? 'active-rate' : ''}`}
          onClick={() => setShowRating(!showRating)}
          title="Rate"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill={userRating !== undefined ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
          {userRating !== undefined && <span className="card-action-score">{userRating}</span>}
        </button>
      </div>

      {/* Rating picker */}
      {showRating && (
        <div className="rating-picker">
          {[...Array(11)].map((_, i) => (
            <button
              key={i}
              className={`rating-num ${userRating === i ? 'active' : ''}`}
              onClick={() => { onRate?.(movie.imdb_id, i); setShowRating(false); }}
            >
              {i}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default MovieList;
