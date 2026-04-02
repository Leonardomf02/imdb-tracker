import { useState, useEffect, useCallback, useRef } from 'react';
import './index.css';
import { fetchMovies, triggerScrape, fetchMe, logout, toggleFavorite, toggleWatchlist, rateMovie, removeRating, getRecommendations, searchIMDb, lookupMoviesByIds, fetchForYou } from './api';
import MovieList from './components/MovieList';
import AuthModal from './components/AuthModal';
import UserMenu from './components/UserMenu';
import RecommendPanel from './components/RecommendPanel';
import OnboardingModal from './components/OnboardingModal';
import PreferencesModal from './components/PreferencesModal';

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
  const [selectedGenres, setSelectedGenres] = useState([]);

  // User state
  const [user, setUser] = useState(null);
  const [showAuth, setShowAuth] = useState(false);
  const [userFavorites, setUserFavorites] = useState([]);
  const [userWatchlist, setUserWatchlist] = useState([]);
  const [userRatings, setUserRatings] = useState({});
  const [activeList, setActiveList] = useState(null); // 'favorites' | 'watchlist' | 'ratings' | null
  const [listMoviesData, setListMoviesData] = useState(null); // fetched movie data for active list
  const [listLoading, setListLoading] = useState(false);
  const [contentType, setContentType] = useState('movie');
  const [showRecommend, setShowRecommend] = useState(false);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [showPreferences, setShowPreferences] = useState(false);
  const [userPreferences, setUserPreferences] = useState(null);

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
        })
        .catch(() => { localStorage.removeItem('token'); });
    }
  }, []);

  const handleAuth = (userData) => {
    setUser(userData);
    fetchMe().then(data => {
      setUserFavorites(data.favorites || []);
      setUserWatchlist(data.watchlist || []);
      setUserRatings(data.ratings || {});
      setUserPreferences(data.preferences || null);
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
        .then(data => setListMoviesData(data.movies || []))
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
      .then(data => setListMoviesData(data.movies || []))
      .catch(() => setListMoviesData([]))
      .finally(() => setListLoading(false));
  }, [activeList, user, userFavorites, userWatchlist, userRatings, contentType]);

  const handleLogout = () => {
    logout();
    setUser(null);
    setUserFavorites([]);
    setUserWatchlist([]);
    setUserRatings({});
    setActiveList(null);
    setUserPreferences(null);
  };

  const handleToggleFav = async (imdbId) => {
    if (!user) { setShowAuth(true); return; }
    const isFav = userFavorites.includes(imdbId);
    try {
      await toggleFavorite(imdbId, isFav);
      setUserFavorites(prev => isFav ? prev.filter(id => id !== imdbId) : [imdbId, ...prev]);
    } catch {}
  };

  const handleToggleWatch = async (imdbId) => {
    if (!user) { setShowAuth(true); return; }
    const inList = userWatchlist.includes(imdbId);
    try {
      await toggleWatchlist(imdbId, inList);
      setUserWatchlist(prev => inList ? prev.filter(id => id !== imdbId) : [imdbId, ...prev]);
    } catch {}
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
      }
    } catch {}
  };

  const loadData = useCallback(async (sortBy, ct, tier) => {
    try {
      setLoading(true);
      setError(null);
      const moviesData = await fetchMovies(sortBy, 5000, ct, tier);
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

  const listLabels = { favorites: 'Favorites', watchlist: 'Watchlist', ratings: 'My Ratings', foryou: 'For You' };

  return (
    <div className="app">
      <header className="header">
        <h1>
          <span className="highlight">IMDb</span> Biggest Risers
        </h1>
        <div className="header-actions">
          <button
            className={`header-icon-btn ${showRecommend ? 'active-rate' : ''}`}
            onClick={() => { setShowRecommend(!showRecommend); if (!showRecommend) setActiveList(null); }}
            title="AI Recommendations"
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z"/></svg>
          </button>
          <button
            className="refresh-btn"
            onClick={handleRefresh}
            disabled={refreshing}
          >
            <span className={refreshing ? 'spin' : ''}>↻</span>
            {refreshing ? 'Refreshing...' : 'Refresh'}
          </button>
          {user ? (
            <>
              <button
                className={`header-icon-btn ${activeList === 'foryou' ? 'active-foryou' : ''}`}
                onClick={() => {
                  if (!userPreferences || (!userPreferences.genres?.length && !userPreferences.decades?.length)) {
                    setShowPreferences(true);
                  } else {
                    setActiveList(activeList === 'foryou' ? null : 'foryou');
                  }
                }}
                title="For You"
              >
                <svg width="17" height="17" viewBox="0 0 24 24" fill={activeList === 'foryou' ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" strokeWidth="1.5"/></svg>
              </button>
              <button
                className={`header-icon-btn ${activeList === 'favorites' ? 'active-fav' : ''}`}
                onClick={() => setActiveList(activeList === 'favorites' ? null : 'favorites')}
                title="Favorites"
              >
                <svg width="17" height="17" viewBox="0 0 24 24" fill={activeList === 'favorites' ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
                {userFavorites.length > 0 && <span className="header-icon-badge">{userFavorites.length}</span>}
              </button>
              <button
                className={`header-icon-btn ${activeList === 'watchlist' ? 'active-watch' : ''}`}
                onClick={() => setActiveList(activeList === 'watchlist' ? null : 'watchlist')}
                title="Watchlist"
              >
                <svg width="17" height="17" viewBox="0 0 24 24" fill={activeList === 'watchlist' ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>
                {userWatchlist.length > 0 && <span className="header-icon-badge">{userWatchlist.length}</span>}
              </button>
              <button
                className={`header-icon-btn ${activeList === 'ratings' ? 'active-rate' : ''}`}
                onClick={() => setActiveList(activeList === 'ratings' ? null : 'ratings')}
                title="My Ratings"
              >
                <svg width="17" height="17" viewBox="0 0 24 24" fill={activeList === 'ratings' ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
                {Object.keys(userRatings).length > 0 && <span className="header-icon-badge">{Object.keys(userRatings).length}</span>}
              </button>
              <UserMenu user={user} onLogout={handleLogout} onShowList={(list) => setActiveList(activeList === list ? null : list)} onShowPreferences={() => setShowPreferences(true)} />
            </>
          ) : (
            <button className="user-login-btn" onClick={() => setShowAuth(true)} title="Sign In">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
            </button>
          )}
        </div>
      </header>

      {activeList && user && (
        <div className="list-header">
          <h2>{listLabels[activeList]}</h2>
          <button className="chip clear" onClick={() => setActiveList(null)}>✕ Close</button>
        </div>
      )}

      {!activeList && (
        <>
          <div className="content-selector">
            {CONTENT_TYPES.map(ct => (
              <button
                key={ct.id}
                className={`content-btn ${contentType === ct.id ? 'active' : ''}`}
                onClick={() => { setContentType(ct.id); setSelectedGenres([]); handleSearchChange(''); }}
              >
                {ct.label}
              </button>
            ))}
          </div>

          <div className="toolbar">
            <div className="search-bar">
              <svg className="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              <input
                type="text"
                className="search-input"
                placeholder="Search IMDb..."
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

            {!isSearching && (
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

      {loading || listLoading ? (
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
      ) : (
        <MovieList
          movies={displayMovies}
          favorites={userFavorites}
          watchlist={userWatchlist}
          ratings={userRatings}
          onToggleFav={handleToggleFav}
          onToggleWatch={handleToggleWatch}
          onRate={handleRate}
          isLoggedIn={!!user}
        />
      )}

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
          onClose={() => setShowRecommend(false)}
        />
      )}
    </div>
  );
}

export default App;
