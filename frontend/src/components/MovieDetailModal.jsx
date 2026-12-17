import { useEffect, useRef, useState } from 'react';
import { getTitleDetails, getTrailer, getTvSeasons, getTvEpisodes, getWatchProviders } from '../api';

// Resize an IMDb image URL by swapping its `._V1_…` token for a sizing spec.
function imdbImg(url, spec) {
  if (!url) return url;
  return url.replace(/\._V1_.*?\.(jpg|png)/i, `._V1_${spec}.$1`);
}

const TYPE_LABELS = {
  movie: 'Movie',
  tvSeries: 'TV Series',
  tvMiniSeries: 'TV Mini Series',
  short: 'Short',
  tvMovie: 'TV Movie',
  tvSpecial: 'TV Special',
  video: 'Video',
};

function formatRuntime(minutes) {
  if (!minutes) return null;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

function formatVotes(n) {
  if (!n) return null;
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return Math.round(n / 1000) + 'K';
  return String(n);
}

// Categorias do "onde ver", pela ordem em que aparecem. Aluguer e compra
// juntam-se numa linha: costumam ser as mesmas lojas e só o preço muda.
const PROVIDER_GROUPS = [
  { label: 'Subscription', kinds: ['flatrate'] },
  { label: 'Free', kinds: ['free', 'ads'] },
  { label: 'Rent or buy', kinds: ['rent', 'buy'] },
];

function providerRows(p) {
  if (!p) return [];
  return PROVIDER_GROUPS
    .map(g => {
      const seen = new Set();
      const items = g.kinds.flatMap(k => p[k] || []).filter(it => !seen.has(it.id) && seen.add(it.id));
      return { label: g.label, items };
    })
    .filter(r => r.items.length > 0);
}

function MovieDetailModal({ movie, isFav, inWatchlist, userRating, onToggleFav, onToggleWatch, onRate, onWatch, isLoggedIn, onClose }) {
  const [details, setDetails] = useState(null);
  const [loading, setLoading] = useState(true);
  const [showRating, setShowRating] = useState(false);
  const [lightbox, setLightbox] = useState(null);
  const [trailer, setTrailer] = useState(null);      // { key } when open
  const [trailerState, setTrailerState] = useState('idle'); // idle | loading | error
  const [seasons, setSeasons] = useState([]);              // [{ season_number, name, episode_count }]
  const [browseSeason, setBrowseSeason] = useState(null);  // season shown in the episode list
  const [episodes, setEpisodes] = useState([]);
  const [episodesLoading, setEpisodesLoading] = useState(false);
  const [seasonsMissing, setSeasonsMissing] = useState(false);
  const [providers, setProviders] = useState(null);       // { region, link, flatrate, … } | null
  const epsRef = useRef(null);

  const isSeries = movie.content_type === 'series' || movie.content_type === 'anime'
    || ['tvSeries', 'tvMiniSeries'].includes(movie.title_type)
    || ['TV Series', 'TV Mini Series'].includes(movie.title_type_text);

  useEffect(() => {
    let cancelled = false;
    getTitleDetails(movie.imdb_id)
      .then(d => { if (!cancelled) setDetails(d); })
      .catch(() => {})
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [movie.imdb_id]);

  // Onde ver legalmente. Falhar aqui (sem TMDB, sem chave) só esconde a secção.
  useEffect(() => {
    let cancelled = false;
    setProviders(null);
    getWatchProviders(movie.imdb_id)
      .then(p => { if (!cancelled) setProviders(p); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [movie.imdb_id]);

  // Series/anime: load the season list, then the first season's episodes.
  useEffect(() => {
    if (!isSeries) return;
    let cancelled = false;
    getTvSeasons(movie.imdb_id)
      .then(d => {
        if (cancelled) return;
        const list = d.seasons || [];
        setSeasons(list);
        setSeasonsMissing(list.length === 0);
        if (list.length) setBrowseSeason(list[0].season_number);
      })
      // Nem todos os títulos existem no TMDB como série (OVAs e especiais entram
      // lá como filme). Nesse caso diz-se, em vez de a secção sumir sem explicação.
      .catch(() => { if (!cancelled) setSeasonsMissing(true); });
    return () => { cancelled = true; };
  }, [isSeries, movie.imdb_id]);

  useEffect(() => {
    if (browseSeason == null) return;
    let cancelled = false;
    setEpisodesLoading(true);
    setEpisodes([]);
    getTvEpisodes(movie.imdb_id, browseSeason)
      .then(d => { if (!cancelled) setEpisodes(d.episodes || []); })
      .catch(() => { if (!cancelled) setEpisodes([]); })
      .finally(() => { if (!cancelled) setEpisodesLoading(false); });
    return () => { cancelled = true; };
  }, [browseSeason, movie.imdb_id]);

  const totalEpisodes = seasons.reduce((sum, s) => sum + (s.episode_count || 0), 0);

  useEffect(() => {
    const handleKey = (e) => {
      if (e.key !== 'Escape') return;
      if (trailer) setTrailer(null);
      else if (lightbox) setLightbox(null);
      else onClose();
    };
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', handleKey);
    return () => {
      document.body.style.overflow = '';
      window.removeEventListener('keydown', handleKey);
    };
  }, [onClose, lightbox, trailer]);

  // Merge: card data first, then enrich with the fetched details.
  const data = { ...movie, ...(details || {}) };
  const images = details?.images || [];
  const backdrop = images.find(im => im.width && im.height && im.width > im.height) || null;
  const poster = data.poster_url ? imdbImg(data.poster_url, 'QL90_UX480_') : null;
  const typeLabel = data.title_type_text || TYPE_LABELS[data.content_type] || TYPE_LABELS[data.title_type] || '';
  const runtime = formatRuntime(data.runtime_minutes);
  const votes = formatVotes(data.vote_count);
  const rank = data.current_rank ?? data.type_rank ?? null;

  const handleWatch = (season, episode) => {
    const payload = (season != null && episode != null)
      ? { ...data, season, episode, forceEpisode: true }
      : data;
    onWatch?.(payload);
    onClose?.();
  };

  const handleTrailer = () => {
    if (trailerState === 'loading') return;
    setTrailerState('loading');
    getTrailer(data.imdb_id)
      .then(t => { setTrailer({ key: t.youtube_key }); setTrailerState('idle'); })
      .catch(() => setTrailerState('error'));
  };

  return (
    <div className="detail-overlay" onClick={onClose}>
      <div className="detail-modal" onClick={e => e.stopPropagation()}>
        <button className="detail-close" onClick={onClose} aria-label="Close">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>

        <div className="detail-hero">
          {(backdrop || poster) && (
            <div
              className="detail-hero-bg"
              style={{ backgroundImage: `url(${imdbImg((backdrop || {}).url || data.poster_url, 'QL75_UX1280_')})` }}
            />
          )}
          <div className="detail-hero-content">
            <div className="detail-poster">
              {poster ? (
                <img src={poster} alt={data.title} />
              ) : (
                <div className="detail-poster-empty">{data.title?.charAt(0)}</div>
              )}
            </div>

            <div className="detail-info">
              <h2 className="detail-title">{data.title}</h2>
              {data.original_title && data.original_title !== data.title && (
                <div className="detail-original">Original title: {data.original_title}</div>
              )}

              <div className="detail-badges">
                {typeLabel && <span className="detail-badge">{typeLabel}</span>}
                {data.year && <span className="detail-badge">{data.year}</span>}
                {data.certificate && <span className="detail-badge">{data.certificate}</span>}
                {runtime && <span className="detail-badge">{runtime}</span>}
                {seasons.length > 0 && (
                  <span className="detail-badge">{seasons.length} {seasons.length === 1 ? 'Season' : 'Seasons'}</span>
                )}
                {totalEpisodes > 0 && (
                  <span className="detail-badge">{totalEpisodes} Episodes</span>
                )}
              </div>

              <div className="detail-stats">
                <div className="detail-stat">
                  <span className="detail-stat-label">IMDb Rating</span>
                  <span className="detail-stat-value">
                    <span className="detail-star">★</span>
                    {data.rating ? data.rating.toFixed ? data.rating.toFixed(1) : data.rating : '—'}
                    {votes && <span className="detail-stat-sub">{votes}</span>}
                  </span>
                </div>
                <div className="detail-stat">
                  <span className="detail-stat-label">Your Rating</span>
                  <button
                    className={`detail-stat-value detail-your-rating ${userRating !== undefined ? 'rated' : ''}`}
                    onClick={() => { if (!isLoggedIn) return; setShowRating(v => !v); }}
                  >
                    <span className="detail-star outline">★</span>
                    {userRating !== undefined ? userRating : 'Rate'}
                  </button>
                </div>
                {rank && (
                  <div className="detail-stat">
                    <span className="detail-stat-label">Popularity</span>
                    <span className="detail-stat-value">#{rank}</span>
                  </div>
                )}
              </div>

              {showRating && (
                <div className="detail-rating-picker">
                  {[...Array(11)].map((_, i) => (
                    <button
                      key={i}
                      className={`rating-num ${userRating === i ? 'active' : ''}`}
                      onClick={() => { onRate?.(data.imdb_id, i); setShowRating(false); }}
                    >
                      {i}
                    </button>
                  ))}
                </div>
              )}

              <div className="detail-actions">
                <button className="detail-action primary" onClick={() => handleWatch()}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4" /></svg>
                  Watch
                </button>
                {isSeries && (
                  <button
                    className="detail-action"
                    onClick={() => epsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                    title="Ver a lista de episódios"
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" /><line x1="8" y1="18" x2="21" y2="18" />
                      <line x1="3" y1="6" x2="3.01" y2="6" /><line x1="3" y1="12" x2="3.01" y2="12" /><line x1="3" y1="18" x2="3.01" y2="18" />
                    </svg>
                    Episodes
                  </button>
                )}
                <button
                  className="detail-action"
                  onClick={handleTrailer}
                  disabled={trailerState === 'loading'}
                  title={trailerState === 'error' ? 'No trailer found' : 'Watch trailer'}
                >
                  {trailerState === 'loading' ? (
                    <div className="loading-spinner small" />
                  ) : (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="23 7 16 12 23 17 23 7" /><rect x="1" y="5" width="15" height="14" rx="2" ry="2" /></svg>
                  )}
                  {trailerState === 'error' ? 'No trailer' : 'Trailer'}
                </button>
                <button
                  className={`detail-action ${isFav ? 'active-fav' : ''}`}
                  onClick={() => onToggleFav?.(data.imdb_id)}
                  title={isFav ? 'Remove from favorites' : 'Add to favorites'}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill={isFav ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" /></svg>
                </button>
                <button
                  className={`detail-action ${inWatchlist ? 'active-watch' : ''}`}
                  onClick={() => onToggleWatch?.(data.imdb_id)}
                  title={inWatchlist ? 'Remove from watchlist' : 'Add to watchlist'}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill={inWatchlist ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" /></svg>
                </button>
                <a
                  className="detail-action"
                  href={`https://www.imdb.com/title/${data.imdb_id}/`}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="View on IMDb"
                >
                  IMDb ↗
                </a>
              </div>

              {data.genres && data.genres.length > 0 && (
                <div className="detail-genres">
                  {data.genres.map(g => <span key={g} className="detail-genre">{g}</span>)}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="detail-body">
          {loading && !details ? (
            <div className="detail-loading"><div className="loading-spinner small" /></div>
          ) : (
            <>
              {(() => {
                const credited = data.directors?.length ? data.directors : data.creators;
                if (!credited?.length) return null;
                const isDir = data.directors?.length > 0;
                const label = isDir
                  ? (credited.length > 1 ? 'Directors' : 'Director')
                  : (credited.length > 1 ? 'Creators' : 'Creator');
                return (
                  <div className="detail-credits">
                    <span className="detail-credits-label">{label}</span>
                    <span className="detail-credits-names">{credited.join(', ')}</span>
                  </div>
                );
              })()}

              {data.plot && <p className="detail-plot">{data.plot}</p>}

              {providers && (() => {
                const rows = providerRows(providers);
                return (
                  <div className="detail-section">
                    <h3 className="detail-section-title">Where to watch</h3>
                    {rows.length === 0 ? (
                      <p className="detail-providers-empty">
                        Not available on any streaming service in {providers.region} right now.
                      </p>
                    ) : (
                      <div className="detail-providers">
                        {rows.map(r => (
                          <div key={r.label} className="detail-providers-row">
                            <span className="detail-providers-label">{r.label}</span>
                            <div className="detail-providers-list">
                              {r.items.map(it => (
                                <a
                                  key={it.id}
                                  className="detail-provider"
                                  href={providers.link || undefined}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  title={it.name}
                                >
                                  {it.logo_url
                                    ? <img src={it.logo_url} alt={it.name} loading="lazy" />
                                    : <span>{it.name}</span>}
                                </a>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    <p className="detail-providers-credit">
                      {providers.region} · data from <a href="https://www.justwatch.com" target="_blank" rel="noopener noreferrer">JustWatch</a>
                    </p>
                  </div>
                );
              })()}

              {isSeries && (seasons.length > 0 || seasonsMissing) && (
                <div className="detail-section" ref={epsRef}>
                  <div className="detail-eps-head">
                    <h3 className="detail-section-title">Episodes</h3>
                    {seasons.length > 1 ? (
                      <div className="detail-eps-seasons">
                        {seasons.map(s => (
                          <button
                            key={s.season_number}
                            className={`detail-season-chip${s.season_number === browseSeason ? ' is-active' : ''}`}
                            onClick={() => setBrowseSeason(s.season_number)}
                          >
                            {s.name || `Season ${s.season_number}`}
                          </button>
                        ))}
                      </div>
                    ) : seasons.length === 1 ? (
                      <span className="detail-eps-count">
                        {seasons[0].name || 'Season 1'} · {seasons[0].episode_count} episódios
                      </span>
                    ) : null}
                  </div>

                  {seasonsMissing && (
                    <p className="detail-eps-missing">
                      O TMDB não tem lista de episódios para este título — carrega em
                      <strong> Watch</strong> para o abrir na mesma.
                    </p>
                  )}

                  <div className="detail-eps-list">
                    {episodesLoading && (
                      <div className="detail-eps-loading"><div className="loading-spinner small" /></div>
                    )}
                    {!episodesLoading && episodes.map(ep => (
                      <button
                        key={ep.episode_number}
                        className="detail-ep"
                        onClick={() => handleWatch(browseSeason, ep.episode_number)}
                      >
                        <div className="detail-ep-thumb">
                          {ep.still_url
                            ? <img src={ep.still_url} alt="" loading="lazy" />
                            : <span className="detail-ep-thumb-num">{ep.episode_number}</span>}
                          <span className="detail-ep-play">
                            <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4" /></svg>
                          </span>
                        </div>
                        <div className="detail-ep-info">
                          <div className="detail-ep-top">
                            <span className="detail-ep-num">E{ep.episode_number}</span>
                            {ep.runtime ? <span className="detail-ep-runtime">{ep.runtime}m</span> : null}
                          </div>
                          <span className="detail-ep-name">{ep.name || `Episode ${ep.episode_number}`}</span>
                          {ep.overview ? <span className="detail-ep-overview">{ep.overview}</span> : null}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {images.length > 0 && (
                <div className="detail-section">
                  <h3 className="detail-section-title">More scenes</h3>
                  <div className="detail-gallery">
                    {images.map((im, i) => (
                      <button
                        key={i}
                        className="detail-shot"
                        onClick={() => setLightbox(im.url)}
                      >
                        <img src={imdbImg(im.url, 'QL75_UX500_')} alt={im.caption || `Scene ${i + 1}`} loading="lazy" />
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {lightbox && (
        <div className="detail-lightbox" onClick={() => setLightbox(null)}>
          <img src={imdbImg(lightbox, 'QL90_UX1280_')} alt="" onClick={e => e.stopPropagation()} />
        </div>
      )}

      {trailer && (
        <div className="detail-lightbox trailer-lightbox" onClick={() => setTrailer(null)}>
          <button className="detail-close" onClick={() => setTrailer(null)} aria-label="Close trailer">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
          <div className="trailer-frame" onClick={e => e.stopPropagation()}>
            <iframe
              src={`https://www.youtube.com/embed/${trailer.key}?autoplay=1&rel=0`}
              title={`${data.title} trailer`}
              allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
              allowFullScreen
              frameBorder="0"
            />
          </div>
        </div>
      )}
    </div>
  );
}

export default MovieDetailModal;
