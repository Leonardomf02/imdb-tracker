import { useState, useEffect, useCallback } from 'react';
import './index.css';
import { fetchMovies, fetchBestRecent, triggerScrape, fetchMe, logout, toggleFavorite, toggleWatchlist, rateMovie, removeRating, lookupMoviesByIds, getToken, isHideBollywood, setHideBollywood } from './api';
import MovieList from './components/MovieList';
import AuthModal from './components/AuthModal';
import UserMenu from './components/UserMenu';
import RecommendPanel from './components/RecommendPanel';
import OnboardingModal from './components/OnboardingModal';
import PreferencesModal from './components/PreferencesModal';
import WatchPlayer from './components/WatchPlayer';
import MovieDetailModal from './components/MovieDetailModal';
import SearchModal from './components/SearchModal';
import UpcomingPanel from './components/UpcomingPanel';
import WatchingPanel from './components/WatchingPanel';
import Chrome from './components/Chrome';
import AdminPanel from './components/AdminPanel';
import Pwa from './components/Pwa';
import { track, startTracking } from './analytics';

// `best_recent` is a movie-only browse mode backed by a different endpoint;
// the rest re-sort the popularity snapshot server-side.
const TABS = [
  { id: 'best_recent', label: 'Best Recent', movieOnly: true },
  { id: 'biggest_gainers', label: 'Biggest Risers' },
  { id: 'rank', label: 'By Rank' },
  { id: 'rating', label: 'Top Rated' },
  { id: 'most_voted', label: 'Most Voted' },
];

const TIERS = [100, 250, 500, 1000];

// Client-side sub-sort for the Best Recent tab (data comes newest-first).
const BEST_RECENT_SORTS = [
  { id: 'newest', label: 'Newest' },
  { id: 'rating', label: 'Top Rated' },
  { id: 'most_voted', label: 'Most Voted' },
];

const CONTENT_TYPES = [
  { id: 'movie', label: 'Movies' },
  { id: 'series', label: 'Series' },
  { id: 'anime', label: 'Anime' },
];

function App() {
  const [movies, setMovies] = useState([]);
  const [activeTab, setActiveTab] = useState('best_recent');
  const [bestRecentSort, setBestRecentSort] = useState('newest');
  const [activeTier, setActiveTier] = useState(1000);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [selectedGenres, setSelectedGenres] = useState(() => {
    try { return JSON.parse(localStorage.getItem('selectedGenres') || '[]'); }
    catch { return []; }
  });
  const [hideBollywood, setHideBollywoodState] = useState(isHideBollywood());

  // Persist genre selection so it survives reload / logout.
  useEffect(() => {
    localStorage.setItem('selectedGenres', JSON.stringify(selectedGenres));
  }, [selectedGenres]);

  // Uma visita por carregamento da página; daqui para a frente a app vai
  // registando o que a pessoa faz (ver analytics.js).
  useEffect(() => { startTracking(); }, []);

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
  const [showUpcoming, setShowUpcoming] = useState(false);
  const [showWatching, setShowWatching] = useState(false);
  const [showAdmin, setShowAdmin] = useState(false);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [showPreferences, setShowPreferences] = useState(false);
  const [userPreferences, setUserPreferences] = useState(null);
  const [watchingMovie, setWatchingMovie] = useState(null);
  const [detailMovie, setDetailMovie] = useState(null);

  // Que combinação de tipo/ordenação as pessoas escolhem para navegar.
  useEffect(() => {
    track('browse', { content_type: contentType, section: 'discover', meta: { tab: activeTab } });
  }, [contentType, activeTab]);

  const handleWatch = useCallback((movie) => {
    const enrichedMovie = movie.content_type
      ? movie
      : { ...movie, content_type: contentType };
    track('watch', {
      imdb_id: movie.imdb_id, title: movie.title,
      content_type: enrichedMovie.content_type,
    });
    setWatchingMovie(enrichedMovie);
  }, [contentType]);

  const openDetail = useCallback((movie) => {
    if (movie) {
      track('detail', {
        imdb_id: movie.imdb_id, title: movie.title,
        content_type: movie.content_type || contentType,
      });
    }
    setDetailMovie(movie);
  }, [contentType]);

  // Switch the active section, keeping them mutually exclusive.
  const openSection = useCallback((section) => {
    setShowRecommend(section === 'recommend');
    setShowUpcoming(section === 'upcoming');
    setShowWatching(section === 'watching');
    setShowAdmin(section === 'admin');
    setActiveList(['favorites', 'watchlist', 'ratings'].includes(section) ? section : null);
    track('section', { section });
  }, []);

  const inSection = showRecommend || showUpcoming || showWatching || showAdmin || activeList;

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

  // Load user on mount if token exists.
  // Erro de auth (401/403) → token inválido, cai a sessão. Erro de rede
  // (servidor desligado/a arrancar) → mantém o token e tenta de novo, para
  // não perder a sessão só porque o servidor estava em baixo neste instante.
  useEffect(() => {
    if (!getToken()) return;
    let cancelled = false;

    const loadUser = (attempt = 0) => {
      fetchMe()
        .then(data => {
          if (cancelled) return;
          setUser(data);
          setUserFavorites(data.favorites || []);
          setUserWatchlist(data.watchlist || []);
          setUserRatings(data.ratings || {});
          setUserPreferences(data.preferences || null);
          refreshContentTypeMap(data.favorites || [], data.watchlist || [], Object.keys(data.ratings || {}));
        })
        .catch(err => {
          if (cancelled) return;
          if (err.isAuthError) {
            logout();
          } else if (attempt < 5) {
            // Servidor indisponível — backoff e nova tentativa, sem tocar no token.
            setTimeout(() => loadUser(attempt + 1), Math.min(1000 * 2 ** attempt, 8000));
          }
        });
    };

    loadUser();
    return () => { cancelled = true; };
  }, [refreshContentTypeMap]);

  const handleAuth = (userData) => {
    setUser(userData);
    fetchMe().then(data => {
      setUser(data);   // a resposta do login não diz se a conta é admin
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
  }, [activeList, user, userFavorites, userWatchlist, userRatings]);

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
      if (sortBy === 'best_recent') {
        const data = await fetchBestRecent();
        setMovies(data.movies || []);
      } else {
        const moviesData = await fetchMovies(sortBy, 5000, ct, tier);
        setMovies(moviesData.movies);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData(activeTab, contentType, activeTier);
  }, [activeTab, contentType, activeTier, hideBollywood, loadData]);

  const toggleHideBollywood = () => {
    const next = !hideBollywood;
    setHideBollywood(next);       // persist first so refetches read the new value
    setHideBollywoodState(next);  // triggers a re-fetch of every open section
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      // Ir buscar dados novos ao IMDb é só para admin; para os outros o botão
      // recarrega o que o servidor já tem (actualizado de 6 em 6 horas).
      if (user?.is_admin) await triggerScrape(contentType);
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

  // A movie matches if it has AT LEAST ONE of the selected genres (OR, not AND).
  const genreFiltered = selectedGenres.length > 0
    ? movies.filter(m =>
        selectedGenres.some(g => m.genres?.includes(g))
      )
    : movies;

  // Best Recent: apply the client-side sub-sort. Biggest risers: only movers up.
  // Other tabs come already sorted from the server.
  let browseMovies;
  if (activeTab === 'best_recent') {
    browseMovies = [...genreFiltered];
    if (bestRecentSort === 'rating') {
      browseMovies.sort((a, b) => (b.rating || 0) - (a.rating || 0));
    } else if (bestRecentSort === 'most_voted') {
      browseMovies.sort((a, b) => (b.vote_count || 0) - (a.vote_count || 0));
    } else {
      browseMovies.sort((a, b) => (b.release_date || '').localeCompare(a.release_date || ''));
    }
  } else if (activeTab === 'biggest_gainers') {
    browseMovies = genreFiltered.filter(m => m.position_change > 0);
  } else {
    browseMovies = genreFiltered;
  }

  // Lists (favorites/watchlist/ratings) follow the content type selected at the top
  let listMovies = (activeList && user) ? listMoviesData : null;
  if (listMovies) {
    listMovies = listMovies.filter(m => m.content_type === contentType);
  }

  const displayMovies = listLoading ? [] : (listMovies || browseMovies);

  // Count saved items of the currently selected content type
  const countFor = (ids) => ids.filter(id => contentTypeMap[id] === contentType).length;

  return (
    <div className="app">
      <Chrome
        types={CONTENT_TYPES}
        contentType={contentType}
        onType={(id) => {
          setContentType(id);
          if (id !== 'movie' && activeTab === 'best_recent') setActiveTab('biggest_gainers');
        }}
        tabs={TABS.filter(t => !t.movieOnly || contentType === 'movie')}
        activeTab={activeTab}
        onTab={setActiveTab}
        tiers={TIERS}
        activeTier={activeTier}
        onTier={setActiveTier}
        bestRecentSorts={BEST_RECENT_SORTS}
        bestRecentSort={bestRecentSort}
        onBestRecentSort={setBestRecentSort}
        genres={allGenres}
        selectedGenres={selectedGenres}
        onToggleGenre={toggleGenre}
        onClearGenres={() => setSelectedGenres([])}
        user={user}
        counts={{
          favorites: countFor(userFavorites),
          watchlist: countFor(userWatchlist),
          ratings: countFor(Object.keys(userRatings)),
        }}
        activeList={activeList}
        showRecommend={showRecommend}
        showUpcoming={showUpcoming}
        showWatching={showWatching}
        showAdmin={showAdmin}
        isAdmin={!!user?.is_admin}
        inSection={!!inSection}
        onSection={openSection}
        onHome={() => { openSection('discover'); window.scrollTo({ top: 0, behavior: 'smooth' }); }}
        onSearch={() => setShowSearch(true)}
        onRefresh={handleRefresh}
        refreshing={refreshing}
        hideBollywood={hideBollywood}
        onToggleBollywood={toggleHideBollywood}
        onLogin={() => setShowAuth(true)}
        onLogout={handleLogout}
        onShowList={(list) => setActiveList(activeList === list ? null : list)}
        onShowPreferences={() => setShowPreferences(true)}
      />


      {showAdmin ? (
        <AdminPanel />
      ) : showUpcoming ? (
        <UpcomingPanel
          contentType={contentType}
          isLoggedIn={!!user}
          hideBollywood={hideBollywood}
          onSelect={openDetail}
        />
      ) : showWatching ? (
        <WatchingPanel
          contentType={contentType}
          onWatch={handleWatch}
          onSelect={openDetail}
        />
      ) : showRecommend ? (
        <RecommendPanel
          contentType={contentType}
          isLoggedIn={!!user}
          hideBollywood={hideBollywood}
          favorites={userFavorites}
          watchlist={userWatchlist}
          ratings={userRatings}
          userPreferences={userPreferences}
          onToggleFav={handleToggleFav}
          onToggleWatch={handleToggleWatch}
          onRate={handleRate}
          onWatch={handleWatch}
          onSelect={openDetail}
          onEditPreferences={() => setShowPreferences(true)}
        />
      ) : loading || listLoading ? (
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
      ) : activeList && displayMovies.length === 0 ? (
        <div className="list-empty">
          No {CONTENT_TYPES.find(c => c.id === contentType)?.label.toLowerCase()} in your {activeList}.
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
          onWatch={handleWatch}
          onSelect={openDetail}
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

      {showSearch && (
        <SearchModal
          contentType={contentType}
          favorites={userFavorites}
          watchlist={userWatchlist}
          ratings={userRatings}
          onToggleFav={handleToggleFav}
          onToggleWatch={handleToggleWatch}
          onRate={handleRate}
          onWatch={handleWatch}
          onSelect={openDetail}
          isLoggedIn={!!user}
          onClose={() => setShowSearch(false)}
        />
      )}

      {watchingMovie && (
        <WatchPlayer
          movie={watchingMovie}
          onClose={() => setWatchingMovie(null)}
        />
      )}

      {detailMovie && (
        <MovieDetailModal
          key={detailMovie.imdb_id}
          movie={detailMovie}
          isFav={userFavorites.includes(detailMovie.imdb_id)}
          inWatchlist={userWatchlist.includes(detailMovie.imdb_id)}
          userRating={userRatings[detailMovie.imdb_id]}
          onToggleFav={handleToggleFav}
          onToggleWatch={handleToggleWatch}
          onRate={handleRate}
          onWatch={handleWatch}
          isLoggedIn={!!user}
          onClose={() => setDetailMovie(null)}
        />
      )}

      <Pwa />
    </div>
  );
}

export default App;
