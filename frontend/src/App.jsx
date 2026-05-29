import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import './index.css';
import { fetchMovies, triggerScrape, fetchMe, logout, toggleFavorite, toggleWatchlist, rateMovie, removeRating, getRecommendations, searchIMDb, lookupMoviesByIds, fetchForYou } from './api';
import MovieList from './components/MovieList';
import AuthModal from './components/AuthModal';
import UserMenu from './components/UserMenu';
import RecommendPanel from './components/RecommendPanel';
import OnboardingModal from './components/OnboardingModal';
import PreferencesModal from './components/PreferencesModal';
import WatchPlayer from './components/WatchPlayer';

const TABS = [
  { id: 'biggest_gainers', label: 'Biggest Risers' },
  { id: 'rank', label: 'By Rank' },
  { id: 'rating', label: 'Top Rated' },
  { id: 'most_voted', label: 'Most Voted' },
];

const TIERS = [100, 250, 500, 1000];

const CONTENT_TYPES = [
  { id: 'movie', label: 'Movies' },
  { id: 'series', label: 'Series' },
  { id: 'anime', label: 'Anime' },
];

function App() {
  const [movies, setMovies] = useState([]);
  const [activeTab, setActiveTab] = useState('biggest_gainers');
  const [activeTier, setActiveTier] = useState(1000);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [search, setSearch] = useState('');
  const [searchResults, setSearchResults] = useState(null);
  const [searchLoading, setSearchLoading] = useState(false);
  const searchTimer = useRef(null);
  const [searchPlaceholderIdx, setSearchPlaceholderIdx] = useState(0);

  const searchPlaceholders = useMemo(() => [
    'Search for "Inception"...',
    'Try "Breaking Bad"...',
    'Search for "The Dark Knight"...',
    'Try "Stranger Things"...',
    'Search for "Interstellar"...',
    'Try "The Office"...',
    'Search for "Pulp Fiction"...',
    'Try "Attack on Titan"...',
    'Search for "The Godfather"...',
    'Try "Oppenheimer"...',
  ], []);

  useEffect(() => {
    const interval = setInterval(() => {
      setSearchPlaceholderIdx(i => (i + 1) % searchPlaceholders.length);
    }, 3000);
    return () => clearInterval(interval);
  }, [searchPlaceholders]);
  const [selectedGenres, setSelectedGenres] = useState([]);

  // User state
  const [user, setUser] = useState(null);
  const [showAuth, setShowAuth] = useState(false);
  const [userFavorites, setUserFavorites] = useState([]);
  const [userWatchlist, setUserWatchlist] = useState([]);
  const [userRatings, setUserRatings] = useState({});
  const [contentTypeMap, setContentTypeMap] = useState({}); // imdb_id -> content_type
  const [activeList, setActiveList] = useState(null); // 'favorites' | 'watchlist' | 'ratings' | null
  const [listMoviesData, setListMoviesData] = useState(null); // fetched movie data for active list
  const [listLoading, setListLoading] = useState(false);
  const [contentType, setContentType] = useState('movie');
  const [showRecommend, setShowRecommend] = useState(false);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [showPreferences, setShowPreferences] = useState(false);
  const [userPreferences, setUserPreferences] = useState(null);
  const [watchingMovie, setWatchingMovie] = useState(null);

  const handleWatch = useCallback((movie) => {
    const enrichedMovie = movie.content_type
      ? movie
      : { ...movie, content_type: contentType };
    setWatchingMovie(enrichedMovie);
  }, [contentType]);

  // Fetch content types for all user's saved IDs
  const refreshContentTypeMap = useCallback((favs, watchIds, ratingIds) => {
    const allIds = [...new Set([...favs, ...watchIds, ...ratingIds])];
    if (allIds.length === 0) return;
    lookupMoviesByIds(allIds)
      .then(data => {
        const map = {};
        for (const m of (data.movies || [])) {
          if (m.imdb_id && m.content_type) map[m.imdb_id] = m.content_type;
        }
        setContentTypeMap(map);
      })
      .catch(() => {});
  }, []);

  // Load user on mount if token exists
  useEffect(() => {
    if (localStorage.getItem('token')) {
      fetchMe()
        .then(data => {
          setUser(data);
          setUserFavorites(data.favorites || []);
          setUserWatchlist(data.watchlist || []);
          setUserRatings(data.ratings || {});
          setUserPreferences(data.preferences || null);
          refreshContentTypeMap(data.favorites || [], data.watchlist || [], Object.keys(data.ratings || {}));
        })
        .catch(() => { localStorage.removeItem('token'); });
    }
  }, [refreshContentTypeMap]);

  const handleAuth = (userData) => {
    setUser(userData);
    fetchMe().then(data => {
      setUserFavorites(data.favorites || []);
      setUserWatchlist(data.watchlist || []);
      setUserRatings(data.ratings || {});
      setUserPreferences(data.preferences || null);
      refreshContentTypeMap(data.favorites || [], data.watchlist || [], Object.keys(data.ratings || {}));
      // Show onboarding if no preferences set yet
      if (!data.preferences || !data.preferences.onboarding_done) {
        setShowOnboarding(true);
      }
    }).catch(() => {});
  };

  // Fetch actual movie data when a list is opened
  useEffect(() => {
    if (!activeList || !user) {
      setListMoviesData(null);
      return;
    }
    if (activeList === 'foryou') {
      setListLoading(true);
      fetchForYou(contentType, 100)
        .then(data => {
          const savedIds = new Set([...userFavorites, ...userWatchlist, ...Object.keys(userRatings)]);
          const filtered = (data.movies || []).filter(m => !savedIds.has(m.imdb_id));
          setListMoviesData(filtered);
        })
        .catch(() => setListMoviesData([]))
        .finally(() => setListLoading(false));
      return;
    }
    let ids = [];
    if (activeList === 'favorites') ids = userFavorites;
    else if (activeList === 'watchlist') ids = userWatchlist;
    else if (activeList === 'ratings') ids = Object.keys(userRatings);
    if (ids.length === 0) {
      setListMoviesData([]);
      return;
    }
    setListLoading(true);
    lookupMoviesByIds(ids)
      .then(data => {
        const all = data.movies || [];
        // Filter by selected content type
        const filtered = all.filter(m => m.content_type === contentType);
        setListMoviesData(filtered);
      })
      .catch(() => setListMoviesData([]))
      .finally(() => setListLoading(false));
  }, [activeList, user, userFavorites, userWatchlist, userRatings, contentType]);

  const handleLogout = () => {
    logout();
    setUser(null);
    setUserFavorites([]);
    setUserWatchlist([]);
    setUserRatings({});
    setContentTypeMap({});
    setActiveList(null);
    setUserPreferences(null);
  };

  const handleToggleFav = async (imdbId) => {
    if (!user) { setShowAuth(true); return; }
    const isFav = userFavorites.includes(imdbId);
    try {
      await toggleFavorite(imdbId, isFav);
      setUserFavorites(prev => isFav ? prev.filter(id => id !== imdbId) : [imdbId, ...prev]);      if (!isFav) setContentTypeMap(prev => ({ ...prev, [imdbId]: contentType }));    } catch {}
  };

  const handleToggleWatch = async (imdbId) => {
    if (!user) { setShowAuth(true); return; }
    const inList = userWatchlist.includes(imdbId);
    try {
      await toggleWatchlist(imdbId, inList);
      setUserWatchlist(prev => inList ? prev.filter(id => id !== imdbId) : [imdbId, ...prev]);      if (!inList) setContentTypeMap(prev => ({ ...prev, [imdbId]: contentType }));    } catch {}
  };

  const handleRate = async (imdbId, score) => {
    if (!user) { setShowAuth(true); return; }
    try {
      if (userRatings[imdbId] === score) {
        await removeRating(imdbId);
        setUserRatings(prev => { const next = { ...prev }; delete next[imdbId]; return next; });
      } else {
        await rateMovie(imdbId, score);
        setUserRatings(prev => ({ ...prev, [imdbId]: score }));
        setContentTypeMap(prev => ({ ...prev, [imdbId]: contentType }));
      }
    } catch {}
  };

  const loadData = useCallback(async (sortBy, ct, tier) => {
    try {
      setLoading(true);
      setError(null);
      // Anime/series have far fewer titles in IMDb's top ranks — skip tier filter
      const effectiveTier = ct === 'anime' ? 5000 : tier;
      const moviesData = await fetchMovies(sortBy, 5000, ct, effectiveTier);
      setMovies(moviesData.movies);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData(activeTab, contentType, activeTier);
  }, [activeTab, contentType, activeTier, loadData]);

  // Debounced IMDb search
  const handleSearchChange = (value) => {
    setSearch(value);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    if (!value.trim() || value.trim().length < 2) {
      setSearchResults(null);
      setSearchLoading(false);
      return;
    }
    setSearchLoading(true);
    searchTimer.current = setTimeout(async () => {
      try {
        const data = await searchIMDb(value.trim(), 20);
        setSearchResults(data.results || []);
      } catch {
        setSearchResults(null);
      } finally {
        setSearchLoading(false);
      }
    }, 400);
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await triggerScrape(contentType);
      await loadData(activeTab, contentType, activeTier);
    } catch (err) {
      setError(err.message);
    } finally {
      setRefreshing(false);
    }
  };

  const allGenres = [...new Set(movies.flatMap(m => m.genres || []))].sort();

  const toggleGenre = (genre) => {
    setSelectedGenres(prev =>
      prev.includes(genre) ? prev.filter(g => g !== genre) : [...prev, genre]
    );
  };

  const genreFiltered = selectedGenres.length > 0
    ? movies.filter(m =>
        selectedGenres.every(g => m.genres?.includes(g))
      )
    : movies;

  // For biggest risers: show ALL movies that went up (position_change > 0)
  // For other tabs: show all movies in tier
  const browseMovies = activeTab === 'biggest_gainers'
    ? genreFiltered.filter(m => m.position_change > 0)
    : genreFiltered;

  // Decide which movies to show
  const listMovies = (activeList && user) ? listMoviesData : null;

  const displayMovies = listLoading ? [] : (listMovies || (searchResults !== null ? searchResults : browseMovies));

  const isSearching = search.trim().length >= 2;

  return (
    <div className="app">
      <header className="header">
        <h1 onClick={() => { setActiveList(null); setShowRecommend(false); window.scrollTo({ top: 0, behavior: 'smooth' }); }} style={{ cursor: 'pointer' }}>
          <span className="highlight">Cine</span>Spot
        </h1>
        <div className="type-seg">
          <div
            className="type-seg-indicator"
            style={{ transform: `translateX(${CONTENT_TYPES.findIndex(c => c.id === contentType) * 100}%)` }}
          />
          {CONTENT_TYPES.map(ct => (
            <button
              key={ct.id}
              className={`type-seg-btn ${contentType === ct.id ? 'active' : ''}`}
              onClick={() => { setContentType(ct.id); setSelectedGenres([]); handleSearchChange(''); }}
            >
              {ct.label}
            </button>
          ))}
        </div>
        <div className="header-actions">
          <button
            className="refresh-btn"
            onClick={handleRefresh}
            disabled={refreshing}
          >
            <span className={refreshing ? 'spin' : ''}>↻</span>
            {refreshing ? 'Refreshing...' : 'Refresh'}
          </button>
          {user ? (
            <UserMenu user={user} onLogout={handleLogout} onShowList={(list) => setActiveList(activeList === list ? null : list)} onShowPreferences={() => setShowPreferences(true)} />
          ) : (
            <button className="user-login-btn" onClick={() => setShowAuth(true)} title="Sign In">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
            </button>
          )}
        </div>
      </header>

      {user && (
        <nav className="section-nav">
          <button
            className={`section-tab ${!activeList && !showRecommend ? 'active' : ''}`}
            onClick={() => { setActiveList(null); setShowRecommend(false); }}
          >
            Discover
          </button>
          <button
            className={`section-tab ${showRecommend ? 'active' : ''}`}
            onClick={() => { setShowRecommend(!showRecommend); if (!showRecommend) setActiveList(null); }}
          >
            Recommendations
          </button>
          <button
            className={`section-tab ${activeList === 'foryou' ? 'active' : ''}`}
            onClick={() => {
              setShowRecommend(false);
              if (!userPreferences || (!userPreferences.genres?.length && !userPreferences.decades?.length)) {
                setShowPreferences(true);
              } else {
                setActiveList(activeList === 'foryou' ? null : 'foryou');
              }
            }}
          >
            For You
          </button>
          <button
            className={`section-tab ${activeList === 'favorites' ? 'active' : ''}`}
            onClick={() => { setShowRecommend(false); setActiveList(activeList === 'favorites' ? null : 'favorites'); }}
          >
            Favorites
            {userFavorites.filter(id => contentTypeMap[id] === contentType).length > 0 && <span className="count-dot">{userFavorites.filter(id => contentTypeMap[id] === contentType).length}</span>}
          </button>
          <button
            className={`section-tab ${activeList === 'watchlist' ? 'active' : ''}`}
            onClick={() => { setShowRecommend(false); setActiveList(activeList === 'watchlist' ? null : 'watchlist'); }}
          >
            Watchlist
            {userWatchlist.filter(id => contentTypeMap[id] === contentType).length > 0 && <span className="count-dot">{userWatchlist.filter(id => contentTypeMap[id] === contentType).length}</span>}
          </button>
          <button
            className={`section-tab ${activeList === 'ratings' ? 'active' : ''}`}
            onClick={() => { setShowRecommend(false); setActiveList(activeList === 'ratings' ? null : 'ratings'); }}
          >
            Ratings
            {Object.keys(userRatings).filter(id => contentTypeMap[id] === contentType).length > 0 && <span className="count-dot">{Object.keys(userRatings).filter(id => contentTypeMap[id] === contentType).length}</span>}
          </button>
        </nav>
      )}

      {!activeList && !showRecommend && (
        <>
          <div className="toolbar">
            <div className="search-bar">
              <svg className="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              <input
                type="text"
                className="search-input"
                placeholder={searchPlaceholders[searchPlaceholderIdx]}
                value={search}
                onChange={e => handleSearchChange(e.target.value)}
              />
              {search && (
                <button className="search-clear" onClick={() => handleSearchChange('')}>✕</button>
              )}
            </div>

            {!isSearching && (
              <div className="seg-group">
                {TABS.map(tab => (
                  <button
                    key={tab.id}
                    className={`seg ${activeTab === tab.id ? 'active' : ''}`}
                    onClick={() => setActiveTab(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            )}

            {!isSearching && contentType !== 'anime' && (
              <div className="seg-group">
                {TIERS.map(tier => (
                  <button
                    key={tier}
                    className={`seg ${activeTier === tier ? 'active' : ''}`}
                    onClick={() => setActiveTier(tier)}
                  >
                    {tier}
                  </button>
                ))}
              </div>
            )}
          </div>

          {isSearching && searchLoading && (
            <div className="search-status">
              <div className="loading-spinner small" />
              <span>Searching IMDb...</span>
            </div>
          )}

          {isSearching && !searchLoading && searchResults !== null && (
            <div className="search-status">
              <span>Found {searchResults.length} result{searchResults.length !== 1 ? 's' : ''} on IMDb</span>
            </div>
          )}

          {!isSearching && !loading && allGenres.length > 0 && (
            <div className="genre-bar">
              {allGenres.map(genre => (
                <button
                  key={genre}
                  className={`chip ${selectedGenres.includes(genre) ? 'active' : ''}`}
                  onClick={() => toggleGenre(genre)}
                >
                  {genre}
                </button>
              ))}
              {selectedGenres.length > 0 && (
                <button
                  className="chip clear"
                  onClick={() => setSelectedGenres([])}
                >
                  ✕
                </button>
              )}
            </div>
          )}
        </>
      )}

      {!showRecommend && (loading || listLoading ? (
        <div className="loading">
          <div className="loading-spinner" />
        </div>
      ) : error ? (
        <div className="error-message">
          <p>{error}</p>
          <button className="refresh-btn" onClick={() => loadData(activeTab, contentType, activeTier)}>
            Try again
          </button>
        </div>
      ) : !showRecommend ? (
        <MovieList
          movies={displayMovies}
          favorites={userFavorites}
          watchlist={userWatchlist}
          ratings={userRatings}
          onToggleFav={handleToggleFav}
          onToggleWatch={handleToggleWatch}
          onRate={handleRate}
          onWatch={handleWatch}
          isLoggedIn={!!user}
        />
      ) : null)}

      {showAuth && <AuthModal onClose={() => setShowAuth(false)} onAuth={handleAuth} />}

      {showOnboarding && (
        <OnboardingModal
          onComplete={(prefs) => { setUserPreferences(prefs); setShowOnboarding(false); }}
          onSkip={() => { setShowOnboarding(false); setUserPreferences({ onboarding_done: 1 }); }}
        />
      )}

      {showPreferences && (
        <PreferencesModal
          preferences={userPreferences}
          onSave={(prefs) => { setUserPreferences(prefs); setShowPreferences(false); }}
          onClose={() => setShowPreferences(false)}
        />
      )}

      {showRecommend && (
        <RecommendPanel
          contentType={contentType}
          isLoggedIn={!!user}
          favorites={userFavorites}
          watchlist={userWatchlist}
          ratings={userRatings}
          onToggleFav={handleToggleFav}
          onToggleWatch={handleToggleWatch}
          onRate={handleRate}
          onWatch={handleWatch}
          onClose={() => setShowRecommend(false)}
        />
      )}

      {watchingMovie && (
        <WatchPlayer
          movie={watchingMovie}
          onClose={() => setWatchingMovie(null)}
        />
      )}
    </div>
  );
}

export default App;
