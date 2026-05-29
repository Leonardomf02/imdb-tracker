import { useEffect, useState, useRef } from 'react';
import { getTmdbId } from '../api';

const PROGRESS_PREFIX = 'vidking_progress_';
const PROVIDER_KEY = 'watch_provider';
const VIDKING_ORIGIN = 'https://www.vidking.net';

const PROVIDERS = [
  {
    id: 'vidking',
    label: 'Vidking',
    build: ({ tmdbId, isSeries, season, episode, progressSec }) => {
      const params = new URLSearchParams({ color: 'a855f7', autoPlay: 'true' });
      if (progressSec > 5) params.set('progress', String(Math.floor(progressSec)));
      if (isSeries) {
        params.set('nextEpisode', 'true');
        params.set('episodeSelector', 'true');
        return `${VIDKING_ORIGIN}/embed/tv/${tmdbId}/${season}/${episode}?${params}`;
      }
      return `${VIDKING_ORIGIN}/embed/movie/${tmdbId}?${params}`;
    },
  },
  {
    id: 'vidsrc',
    label: 'VidSrc (EN subs)',
    build: ({ tmdbId, isSeries, season, episode }) => {
      const params = new URLSearchParams({ ds_lang: 'en' });
      if (isSeries) {
        return `https://vidsrc.xyz/embed/tv/${tmdbId}/${season}-${episode}?${params}`;
      }
      return `https://vidsrc.xyz/embed/movie/${tmdbId}?${params}`;
    },
  },
  {
    id: 'vidlink',
    label: 'VidLink',
    build: ({ tmdbId, isSeries, season, episode, progressSec }) => {
      const params = new URLSearchParams({ primaryColor: 'a855f7', autoplay: 'true' });
      if (progressSec > 5) params.set('startAt', String(Math.floor(progressSec)));
      if (isSeries) {
        return `https://vidlink.pro/tv/${tmdbId}/${season}/${episode}?${params}`;
      }
      return `https://vidlink.pro/movie/${tmdbId}?${params}`;
    },
  },
  {
    id: 'autoembed',
    label: 'AutoEmbed',
    build: ({ tmdbId, isSeries, season, episode }) => {
      if (isSeries) {
        return `https://player.autoembed.cc/embed/tv/${tmdbId}/${season}/${episode}`;
      }
      return `https://player.autoembed.cc/embed/movie/${tmdbId}`;
    },
  },
];

function readSavedProgress(imdbId) {
  try {
    const raw = localStorage.getItem(PROGRESS_PREFIX + imdbId);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function saveProgress(imdbId, payload) {
  try {
    localStorage.setItem(PROGRESS_PREFIX + imdbId, JSON.stringify(payload));
  } catch {}
}

function readSavedProvider() {
  const id = localStorage.getItem(PROVIDER_KEY);
  return PROVIDERS.find(p => p.id === id) ? id : 'vidking';
}

function WatchPlayer({ movie, onClose }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [embedUrl, setEmbedUrl] = useState(null);
  const [providerId, setProviderId] = useState(readSavedProvider);
  const lastWriteRef = useRef(0);

  const isSeries = movie.content_type === 'series' || movie.content_type === 'anime';

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    getTmdbId(movie.imdb_id)
      .then(data => {
        if (cancelled) return;
        const saved = readSavedProgress(movie.imdb_id);
        const provider = PROVIDERS.find(p => p.id === providerId) || PROVIDERS[0];
        const url = provider.build({
          tmdbId: data.tmdb_id,
          isSeries: data.media_type === 'tv' || isSeries,
          season: saved?.season || 1,
          episode: saved?.episode || 1,
          progressSec: saved?.currentTime || 0,
        });
        setEmbedUrl(url);
      })
      .catch(err => {
        if (!cancelled) setError(err.message || 'Failed to load player');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => { cancelled = true; };
  }, [movie.imdb_id, isSeries, providerId]);

  useEffect(() => {
    const handleMessage = (event) => {
      if (event.origin !== VIDKING_ORIGIN) return;
      const msg = event.data;
      if (!msg || msg.type !== 'PLAYER_EVENT' || !msg.data) return;

      const { event: ev, currentTime, duration, season, episode } = msg.data;
      if (typeof currentTime !== 'number') return;

      const now = Date.now();
      if (ev === 'timeupdate' && now - lastWriteRef.current < 5000) return;
      lastWriteRef.current = now;

      saveProgress(movie.imdb_id, {
        currentTime,
        duration,
        season,
        episode,
        updatedAt: now,
      });
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [movie.imdb_id]);

  useEffect(() => {
    const handleKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', handleKey);
    return () => {
      document.body.style.overflow = '';
      window.removeEventListener('keydown', handleKey);
    };
  }, [onClose]);

  const handleProviderChange = (e) => {
    const id = e.target.value;
    setProviderId(id);
    localStorage.setItem(PROVIDER_KEY, id);
  };

  return (
    <div className="watch-overlay" onClick={onClose}>
      <div className="watch-container" onClick={e => e.stopPropagation()}>
        <div className="watch-header">
          <div className="watch-title">
            <span className="watch-title-name">{movie.title}</span>
            {movie.year && <span className="watch-title-year">{movie.year}</span>}
          </div>
          <div className="watch-actions">
            <select
              className="watch-provider"
              value={providerId}
              onChange={handleProviderChange}
              aria-label="Streaming server"
            >
              {PROVIDERS.map(p => (
                <option key={p.id} value={p.id}>{p.label}</option>
              ))}
            </select>
            <button className="watch-close" onClick={onClose} aria-label="Close player">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
            </button>
          </div>
        </div>

        <div className="watch-frame">
          {loading && (
            <div className="watch-status">
              <div className="loading-spinner" />
              <span>Loading player…</span>
            </div>
          )}
          {error && !loading && (
            <div className="watch-status watch-error">
              <span>{error}</span>
              {error.includes('TMDB_API_KEY') && (
                <span className="watch-error-hint">
                  Add <code>TMDB_API_KEY</code> to the backend <code>.env</code> and restart.
                </span>
              )}
            </div>
          )}
          {!loading && !error && embedUrl && (
            <iframe
              key={embedUrl}
              src={embedUrl}
              title={`Watch ${movie.title}`}
              allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
              allowFullScreen
              frameBorder="0"
            />
          )}
        </div>
      </div>
    </div>
  );
}

export default WatchPlayer;
