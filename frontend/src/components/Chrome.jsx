import { Dropdown, MenuItem, MenuCheck, MenuLabel } from './Menu';
import UserMenu from './UserMenu';

// The chrome: brand bar + navigation + browse controls. Editorial style — text
// links, a large section title, no boxes. Below it, cards/panels/modals are
// unaffected.
//
// The five browse tabs collapse into one Sort menu, the four tiers into one,
// the genre wall into a checklist, and the three saved lists into a single
// Library menu carrying their counts.

const SECTIONS = [
  { id: 'discover', label: 'Discover' },
  { id: 'recommend', label: 'For You' },
  { id: 'upcoming', label: 'Upcoming' },
  { id: 'watching', label: 'Watching' },
];

// Só aparece a quem tem a flag de admin; o backend valida à mesma em cada pedido.
const ADMIN_SECTION = { id: 'admin', label: 'Admin' };

const LISTS = [
  { id: 'favorites', label: 'Favorites' },
  { id: 'watchlist', label: 'Watchlist' },
  { id: 'ratings', label: 'Ratings' },
];

const ICONS = {
  library: <><path d="M4 5h5a3 3 0 0 1 3 3v11a2.5 2.5 0 0 0-2.5-2.5H4z" /><path d="M20 5h-5a3 3 0 0 0-3 3v11a2.5 2.5 0 0 1 2.5-2.5H20z" /></>,
  search: <><circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" /></>,
  block: <><circle cx="12" cy="12" r="9" /><line x1="5.6" y1="5.6" x2="18.4" y2="18.4" /></>,
  refresh: <><polyline points="21 4 21 10 15 10" /><path d="M20 14a8 8 0 1 1-2.3-6.3L21 10" /></>,
  user: <><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></>,
};

const Icon = ({ name, size = 19 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
       strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {ICONS[name]}
  </svg>
);

// ── shared pieces ───────────────────────────────────────────────

function Brand({ onClick }) {
  return (
    <button className="ch-brand" onClick={onClick}>
      <span className="highlight">Cine</span>Spot
    </button>
  );
}

function TypeSeg({ types, contentType, onPick }) {
  return (
    <div className="type-seg">
      <div
        className="type-seg-indicator"
        style={{ transform: `translateX(${types.findIndex(c => c.id === contentType) * 100}%)` }}
      />
      {types.map(ct => (
        <button
          key={ct.id}
          className={`type-seg-btn ${contentType === ct.id ? 'active' : ''}`}
          onClick={() => onPick(ct.id)}
        >
          {ct.label}
        </button>
      ))}
    </div>
  );
}

function Actions({ p }) {
  return (
    <div className="ch-actions">
      <button className="ch-icon" onClick={p.onSearch} title="Search" aria-label="Search">
        <Icon name="search" />
      </button>
      <button
        className={`ch-icon${p.hideBollywood ? ' is-on' : ''}`}
        onClick={p.onToggleBollywood}
        title={p.hideBollywood ? 'Filmes da Índia ocultos — clica para mostrar' : 'Ocultar filmes da Índia (Bollywood)'}
        aria-pressed={p.hideBollywood}
      >
        <Icon name="block" />
      </button>
      <button
        className={`ch-icon${p.refreshing ? ' is-spinning' : ''}`}
        onClick={p.onRefresh}
        disabled={p.refreshing}
        title="Refresh"
        aria-label="Refresh"
      >
        <Icon name="refresh" />
      </button>
      {p.user ? (
        <UserMenu
          user={p.user}
          onLogout={p.onLogout}
          onShowList={p.onShowList}
          onShowPreferences={p.onShowPreferences}
        />
      ) : (
        <button className="ch-icon is-solid" onClick={p.onLogin} title="Sign in">
          <Icon name="user" />
        </button>
      )}
    </div>
  );
}

function SortMenu({ p, bare = false }) {
  const current = p.tabs.find(t => t.id === p.activeTab);
  return (
    <Dropdown label={bare ? null : 'Sort'} value={current?.label || 'Browse'} bare={bare}>
      {({ close }) => p.tabs.map(t => (
        <MenuItem key={t.id} active={t.id === p.activeTab} close={close} onClick={() => p.onTab(t.id)}>
          {t.label}
        </MenuItem>
      ))}
    </Dropdown>
  );
}

// Best Recent has its own sub-sort; every other tab slices by popularity tier.
function ScopeMenu({ p }) {
  if (p.activeTab === 'best_recent') {
    const cur = p.bestRecentSorts.find(s => s.id === p.bestRecentSort);
    return (
      <Dropdown label="Order" value={cur?.label} align="end">
        {({ close }) => p.bestRecentSorts.map(s => (
          <MenuItem key={s.id} active={s.id === p.bestRecentSort} close={close} onClick={() => p.onBestRecentSort(s.id)}>
            {s.label}
          </MenuItem>
        ))}
      </Dropdown>
    );
  }
  return (
    <Dropdown label="Top" value={p.activeTier} align="end">
      {({ close }) => p.tiers.map(t => (
        <MenuItem key={t} active={t === p.activeTier} close={close} onClick={() => p.onTier(t)}>
          Top {t}
        </MenuItem>
      ))}
    </Dropdown>
  );
}

function GenreMenu({ p }) {
  if (!p.genres.length) return null;
  return (
    <Dropdown
      label="Genres"
      value={p.selectedGenres.length ? null : 'All'}
      count={p.selectedGenres.length}
      align="end"
      wide
    >
      {() => (
        <>
          <MenuLabel
            action={p.selectedGenres.length > 0 && (
              <button className="dd-head-action" onClick={p.onClearGenres}>Clear</button>
            )}
          >
            Filter by genre
          </MenuLabel>
          <div className="dd-grid">
            {p.genres.map(g => (
              <MenuCheck
                key={g}
                checked={p.selectedGenres.includes(g)}
                onClick={() => p.onToggleGenre(g)}
              >
                {g}
              </MenuCheck>
            ))}
          </div>
        </>
      )}
    </Dropdown>
  );
}

function LibraryMenu({ p }) {
  if (!p.user) return null;
  const active = LISTS.find(l => l.id === p.activeList);
  return (
    <Dropdown
      label={active ? null : 'Library'}
      value={active?.label}
      active={!!active}
      icon={<Icon name="library" size={15} />}
    >
      {({ close }) => LISTS.map(l => (
        <MenuItem
          key={l.id}
          active={p.activeList === l.id}
          hint={p.counts[l.id]}
          close={close}
          onClick={() => p.onSection(p.activeList === l.id ? 'discover' : l.id)}
        >
          {l.label}
        </MenuItem>
      ))}
    </Dropdown>
  );
}

function sectionOf(p) {
  if (p.showRecommend) return 'recommend';
  if (p.showUpcoming) return 'upcoming';
  if (p.showWatching) return 'watching';
  if (p.showAdmin) return 'admin';
  if (p.activeList) return p.activeList;
  return 'discover';
}

function sectionsFor(p) {
  return p.isAdmin ? [...SECTIONS, ADMIN_SECTION] : SECTIONS;
}

function titleOf(p) {
  const s = sectionOf(p);
  const list = LISTS.find(l => l.id === s);
  if (list) return list.label;
  if (s !== 'discover') return sectionsFor(p).find(x => x.id === s)?.label || s;
  return p.tabs.find(t => t.id === p.activeTab)?.label || 'Discover';
}

export default function Chrome(p) {
  const current = sectionOf(p);
  const onDiscover = current === 'discover';
  return (
    <>
      <header className="ch ch-ed-top">
        <Brand onClick={p.onHome} />
        {p.user && (
          <nav className="ch-ed-links">
            {sectionsFor(p).map(s => (
              <button
                key={s.id}
                className={`ch-ed-link${current === s.id ? ' is-active' : ''}`}
                onClick={() => p.onSection(s.id)}
              >
                {s.label}
              </button>
            ))}
            <LibraryMenu p={p} />
          </nav>
        )}
        <Actions p={p} />
      </header>

      <div className="ch-ed-head">
        <div className="ch-ed-title">
          {onDiscover
            ? <SortMenu p={p} bare />
            : <h1 className="ch-heading is-big">{titleOf(p)}</h1>}
          {/* o painel de administração não é por tipo de conteúdo */}
          {!p.showAdmin && (
            <TypeSeg types={p.types} contentType={p.contentType} onPick={p.onType} />
          )}
        </div>
        {!p.inSection && (
          <div className="ch-controls">
            <GenreMenu p={p} />
            <ScopeMenu p={p} />
          </div>
        )}
      </div>
    </>
  );
}
