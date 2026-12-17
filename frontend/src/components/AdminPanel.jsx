import { useCallback, useEffect, useRef, useState } from 'react';
import { deleteUserAccount, fetchAdminRecent, fetchAdminStats } from '../api';

// Painel de administração: quem entra, por onde anda e o que vê.
//
// As classes CSS chamam-se `dash-*` e não `ad-*`: `.ad-panel`, `.ad-card`,
// `.ad-grid`, `.ad-tile`, `.ad-table` e `.ad-note` são regras cosméticas
// literais da EasyList, e o uBlock escondia o painel inteiro um segundo depois
// de ele aparecer. Mesma razão pela qual o endpoint se chama `/api/pulse`.
//
// Cores: as séries únicas usam o roxo da app; onde há categorias a comparar
// (tipo de conteúdo, dispositivo) usa-se uma paleta validada para daltonismo
// (o roxo e o azul da app são indistinguíveis em deuteranopia, ΔE 0.9), sempre
// com o nome escrito ao lado, para a cor nunca ser o único sinal.
const ACCENT = '#a855f7';
const CATEGORICAL = ['#3987e5', '#d95926', '#199e70', '#c98500'];

const RANGES = [
  { days: 7, label: '7 dias' },
  { days: 30, label: '30 dias' },
  { days: 90, label: '90 dias' },
];

const SECTION_LABELS = {
  discover: 'Discover', recommend: 'For You', upcoming: 'Upcoming',
  watching: 'Watching', favorites: 'Favorites', watchlist: 'Watchlist',
  ratings: 'Ratings', admin: 'Admin',
};

const EVENT_LABELS = {
  visit: 'entrou no site', section: 'abriu', browse: 'mudou de vista',
  detail: 'viu detalhes de', watch: 'pôs a dar', search: 'pesquisou',
  search_select: 'escolheu da pesquisa', login: 'iniciou sessão',
  register: 'criou conta', login_failed: 'falhou o login como',
  account_deleted: 'apagou a conta',
};

const FEED_PAGE = 50;

// "PT" → 🇵🇹 (letras de indicador regional). No Windows aparece "PT", que também serve.
function flag(code) {
  if (!code || code.length !== 2) return '';
  return String.fromCodePoint(...[...code.toUpperCase()].map(c => 0x1f1a5 + c.charCodeAt(0)));
}

const DEVICE_LABELS = {
  mobile: 'Telemóvel', desktop: 'Computador', tablet: 'Tablet',
  bot: 'Robôs', unknown: 'Desconhecido',
};

function num(n) {
  return (n ?? 0).toLocaleString('pt-PT');
}

function hours(h) {
  if (!h) return '0h';
  if (h < 1) return `${Math.round(h * 60)}min`;
  return `${h.toString().replace('.', ',')}h`;
}

function dayLabel(iso) {
  const [, m, d] = iso.split('-');
  return `${d}/${m}`;
}

function timeAgo(iso) {
  if (!iso) return '—';
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 60) return 'agora';
  if (diff < 3600) return `há ${Math.floor(diff / 60)}min`;
  if (diff < 86400) return `há ${Math.floor(diff / 3600)}h`;
  return `há ${Math.floor(diff / 86400)}d`;
}

// Barra com o topo arredondado e a base quadrada, assente na linha de base.
function columnPath(x, y, w, h, r = 4) {
  if (h <= 0) return '';
  const rr = Math.min(r, w / 2, h);
  return `M${x},${y + h} L${x},${y + rr} Q${x},${y} ${x + rr},${y} `
       + `L${x + w - rr},${y} Q${x + w},${y} ${x + w},${y + rr} L${x + w},${y + h} Z`;
}

// O SVG é desenhado à largura real do cartão em vez de ser esticado por um
// viewBox fixo: assim os rótulos e as barras ficam do tamanho que se pediu, e
// não multiplicados pelo factor de escala do contentor.
function useMeasuredWidth(fallback = 640) {
  const ref = useRef(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const w = Math.round(entry.contentRect.width);
      if (w > 0) setWidth(w);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

function Tile({ label, value, hint }) {
  return (
    <div className="dash-tile">
      <span className="dash-tile-label">{label}</span>
      <span className="dash-tile-value">{value}</span>
      {hint && <span className="dash-tile-hint">{hint}</span>}
    </div>
  );
}

function Card({ title, subtitle, children, wide = false }) {
  return (
    <section className={`dash-card${wide ? ' is-wide' : ''}`}>
      <header className="dash-card-head">
        <h3>{title}</h3>
        {subtitle && <span>{subtitle}</span>}
      </header>
      {children}
    </section>
  );
}

// Série única ao longo do tempo. Sem legenda de propósito: só há uma cor, e o
// título já diz o que está desenhado.
function Columns({ data, valueKey, format = num, label }) {
  const [hover, setHover] = useState(null);
  const [wrapRef, W] = useMeasuredWidth();
  const H = 170, PAD_B = 22, PAD_T = 10;
  const max = Math.max(1, ...data.map(d => d[valueKey] || 0));
  const band = W / Math.max(data.length, 1);
  const barW = Math.min(24, Math.max(3, band - 4));   // nunca enche a faixa: o resto é ar
  const plotH = H - PAD_B - PAD_T;

  // Rótulos do eixo só de tantos em tantos, senão sobrepõem-se.
  const step = Math.ceil(data.length / 10);

  return (
    <div className="dash-chart" ref={wrapRef}>
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="dash-svg" role="img" aria-label={label}>
        <line x1="0" y1={H - PAD_B} x2={W} y2={H - PAD_B} className="dash-axis" />
        {data.map((d, i) => {
          const v = d[valueKey] || 0;
          const h = v > 0 ? Math.max(2, (v / max) * plotH) : 0;
          const x = i * band + (band - barW) / 2;
          const y = H - PAD_B - h;
          return (
            <g key={d.day ?? d.hour ?? i}>
              <path d={columnPath(x, y, barW, h)} fill={ACCENT} opacity={hover === i ? 1 : 0.85} />
              {/* alvo de rato maior do que a barra, para não ser preciso pontaria */}
              <rect
                x={i * band} y={PAD_T} width={band} height={plotH}
                fill="transparent"
                onMouseEnter={() => setHover(i)}
                onMouseLeave={() => setHover(null)}
              />
              {i % step === 0 && (
                <text x={i * band + band / 2} y={H - 7} className="dash-tick">
                  {d.day ? dayLabel(d.day) : `${d.hour}h`}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      {hover !== null && (
        <div
          className="dash-tip"
          style={{ left: `${((hover + 0.5) / data.length) * 100}%` }}
        >
          <strong>{format(data[hover][valueKey])}</strong>
          <span>{data[hover].day ? dayLabel(data[hover].day) : `${data[hover].hour}h–${data[hover].hour + 1}h`}</span>
        </div>
      )}
    </div>
  );
}

// Magnitude por categoria. Barras em HTML: são responsivas sem medir nada e o
// rótulo fica sempre fora da barra, nunca cortado.
function BarRows({ items, labelKey, valueKey, format = num, colors = null, empty }) {
  if (!items?.length) return <p className="dash-empty">{empty}</p>;
  const max = Math.max(...items.map(i => i[valueKey] || 0), 1);
  return (
    <ul className="dash-bars">
      {items.map((item, i) => (
        <li key={item[labelKey] ?? i}>
          <span className="dash-bar-label">
            {colors && <i className="dash-swatch" style={{ background: colors[i % colors.length] }} />}
            {item[labelKey] || '—'}
          </span>
          <span className="dash-bar-track">
            <span
              className="dash-bar-fill"
              style={{
                width: `${Math.max(2, ((item[valueKey] || 0) / max) * 100)}%`,
                background: colors ? colors[i % colors.length] : ACCENT,
              }}
            />
          </span>
          <span className="dash-bar-value">{format(item[valueKey])}</span>
        </li>
      ))}
    </ul>
  );
}

function TitleTable({ items, columns, empty }) {
  if (!items?.length) return <p className="dash-empty">{empty}</p>;
  return (
    <div className="dash-table-wrap">
      <table className="dash-table">
        <thead>
          <tr>{columns.map(c => <th key={c.key} className={c.numeric ? 'is-num' : ''}>{c.label}</th>)}</tr>
        </thead>
        <tbody>
          {items.map((row, i) => (
            <tr key={row.imdb_id || row.id || row.query || i}>
              {columns.map(c => (
                <td key={c.key} className={c.numeric ? 'is-num' : ''}>
                  {c.render ? c.render(row) : (row[c.key] ?? '—')}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Últimas acções com scroll infinito: a lista tem altura fixa e, quando o fim
// dela fica à vista, vem a página seguinte — até ao primeiro evento guardado.
function RecentFeed() {
  const [items, setItems] = useState([]);
  const [next, setNext] = useState(null);
  const [done, setDone] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const listRef = useRef(null);
  const endRef = useRef(null);
  const busy = useRef(true);

  const fetchPage = useCallback((before) => {
    busy.current = true;
    return fetchAdminRecent(before, FEED_PAGE)
      .then(page => {
        setItems(prev => (before ? [...prev, ...page.items] : page.items));
        setNext(page.next_before);
        setDone(!page.next_before);
        setError(null);
      })
      .catch(err => setError(err.message))
      .finally(() => { busy.current = false; setLoading(false); });
  }, []);

  const loadMore = useCallback((before) => {
    if (busy.current) return;
    setLoading(true);
    fetchPage(before);
  }, [fetchPage]);

  useEffect(() => { fetchPage(null); }, [fetchPage]);

  useEffect(() => {
    const root = listRef.current, end = endRef.current;
    if (!root || !end || done || error) return;
    // margem de 200px: a página seguinte chega antes de se bater no fundo
    const observer = new IntersectionObserver(
      ([entry]) => { if (entry.isIntersecting && next) loadMore(next); },
      { root, rootMargin: '200px' },
    );
    observer.observe(end);
    return () => observer.disconnect();
  }, [next, done, error, loadMore]);

  if (!items.length && !loading && !error) return <p className="dash-empty">Nada ainda.</p>;

  return (
    <ul className="dash-feed" ref={listRef}>
      {items.map(r => (
        <li key={r.id}>
          <span className="dash-feed-when" title={new Date(r.ts).toLocaleString('pt-PT')}>{timeAgo(r.ts)}</span>
          <span className="dash-feed-who">
            {r.username || (r.visitor_id === 'server' ? 'anónimo' : `visitante ${r.visitor_id.slice(0, 4)}`)}
          </span>
          <span className="dash-feed-what">
            {EVENT_LABELS[r.event] || r.event}
            {' '}
            <strong>
              {r.title || SECTION_LABELS[r.section] || r.query || r.section || ''}
            </strong>
          </span>
          <span className="dash-feed-where" title={r.ip || ''}>
            {r.ip && <code>{r.ip}</code>}
            {r.geo?.place && <span>{flag(r.geo.country)} {r.geo.place}</span>}
          </span>
          <span className="dash-feed-device">{DEVICE_LABELS[r.device] || r.device}</span>
        </li>
      ))}
      <li className="dash-feed-end" ref={endRef}>
        {error ? (
          <button className="dash-link" onClick={() => loadMore(next)}>Falhou ({error}) — tentar outra vez</button>
        ) : loading ? 'a carregar…' : done ? `fim · ${num(items.length)} acções` : ''}
      </li>
    </ul>
  );
}

// Apagar pede confirmação no próprio botão: um clique perdido não pode apagar
// uma conta. Se não se confirmar em 5 segundos, o botão volta ao normal.
function DeleteUserButton({ user, onDeleted }) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 5000);
    return () => clearTimeout(t);
  }, [armed]);

  if (user.is_admin) return null;

  const doDelete = () => {
    setBusy(true);
    setError(null);
    deleteUserAccount(user.id)
      .then(() => onDeleted(user))
      .catch(err => { setError(err.message); setArmed(false); })
      .finally(() => setBusy(false));
  };

  if (!armed) {
    return (
      <span className="dash-del">
        <button className="dash-del-btn" onClick={() => setArmed(true)} title={`Apagar a conta ${user.username}`}>
          Apagar
        </button>
        {error && <span className="dash-del-error">{error}</span>}
      </span>
    );
  }
  return (
    <span className="dash-del">
      <button className="dash-del-btn is-armed" onClick={doDelete} disabled={busy}>
        {busy ? 'a apagar…' : `Apagar ${user.username}?`}
      </button>
      <button className="dash-del-cancel" onClick={() => setArmed(false)} disabled={busy}>Cancelar</button>
    </span>
  );
}

function AdminPanel() {
  const [days, setDays] = useState(30);
  const [stats, setStats] = useState(null);
  // O erro guarda o período a que diz respeito: assim mudar de período limpa-o
  // sozinho, sem ser preciso mexer em estado dentro do corpo do efeito.
  const [error, setError] = useState(null);
  // Sobe a cada conta apagada: volta a pedir as estatísticas e recomeça o feed,
  // que passa a ter o "apagou a conta" no topo.
  const [reload, setReload] = useState(0);
  const [notice, setNotice] = useState(null);

  useEffect(() => {
    let cancelled = false;
    fetchAdminStats(days)
      .then(data => { if (!cancelled) { setStats(data); setError(null); } })
      .catch(err => { if (!cancelled) setError({ days, message: err.message }); });
    return () => { cancelled = true; };
  }, [days, reload]);

  const handleDeleted = (user) => {
    setNotice(`Conta ${user.username} apagada, com os favoritos, listas, notas e progresso dela.`);
    setReload(n => n + 1);
  };

  const failed = error && error.days === days;
  const loading = !failed && (!stats || stats.range_days !== days);

  if (failed) {
    return <div className="error-message"><p>{error.message}</p></div>;
  }
  if (!stats) {
    return <div className="loading"><div className="loading-spinner" /></div>;
  }

  const t = stats.totals;
  const noData = t.events_range === 0;

  return (
    <div className="dash-panel">
      <div className="dash-filters">
        {RANGES.map(r => (
          <button
            key={r.days}
            className={`dash-range${days === r.days ? ' is-active' : ''}`}
            onClick={() => setDays(r.days)}
          >
            {r.label}
          </button>
        ))}
        <span className="dash-updated">
          {loading ? 'a actualizar…' : `actualizado ${timeAgo(stats.generated_at)}`}
        </span>
      </div>

      {notice && (
        <p className="dash-note" role="status">
          {notice}
          <button className="dash-link" onClick={() => setNotice(null)}>fechar</button>
        </p>
      )}

      {noData && (
        <p className="dash-note">
          Ainda não há visitas registadas neste período. Os dados começam a aparecer
          à medida que as pessoas forem usando o site.
        </p>
      )}

      <div className="dash-tiles">
        <Tile label="Visitantes hoje" value={num(t.visitors_today)} hint={`${num(t.sessions_today)} visitas`} />
        <Tile label={`Visitantes · ${days}d`} value={num(t.visitors_range)} hint={`${num(t.sessions_range)} visitas`} />
        <Tile label="Páginas vistas" value={num(t.views_range)} hint={`${num(t.events_range)} acções`} />
        <Tile label="Contas activas" value={num(t.active_users_range)} hint={`de ${num(t.registered_users)} registadas`} />
        <Tile label="Horas vistas" value={hours(t.watch_hours_range)} hint={`${hours(t.watch_hours_total)} desde sempre`} />
        <Tile label="Títulos vistos" value={num(t.titles_watched)} hint={`${num(t.titles_finished)} até ao fim`} />
      </div>

      <div className="dash-grid">
        <Card title="Visitantes por dia" subtitle={`últimos ${days} dias`} wide>
          <Columns data={stats.daily} valueKey="visitors" label="Visitantes por dia" />
        </Card>

        <Card title="Horas vistas por dia" subtitle="tempo real de reprodução" wide>
          <Columns data={stats.daily} valueKey="watch_hours" format={hours} label="Horas vistas por dia" />
        </Card>

        <Card title="A que horas usam o site" subtitle="hora local, todo o período" wide>
          <Columns data={stats.hourly} valueKey="events" label="Actividade por hora" />
        </Card>

        <Card title="Secções mais abertas">
          <BarRows
            items={stats.sections.map(s => ({ ...s, name: SECTION_LABELS[s.section] || s.section }))}
            labelKey="name" valueKey="views"
            empty="Sem navegação registada."
          />
        </Card>

        <Card title="Filmes, séries ou anime">
          <BarRows
            items={stats.content_types}
            labelKey="content_type" valueKey="events" colors={CATEGORICAL}
            empty="Sem dados."
          />
        </Card>

        <Card title="Em que aparelhos">
          <BarRows
            items={stats.devices.map(d => ({ ...d, name: DEVICE_LABELS[d.device] || d.device }))}
            labelKey="name" valueKey="sessions" colors={CATEGORICAL}
            format={n => `${num(n)} visitas`}
            empty="Sem dados."
          />
        </Card>

        <Card title="Títulos mais abertos" subtitle="ficha aberta">
          <TitleTable
            items={stats.top_viewed}
            empty="Ninguém abriu fichas neste período."
            columns={[
              { key: 'title', label: 'Título' },
              { key: 'views', label: 'Aberturas', numeric: true },
              { key: 'visitors', label: 'Pessoas', numeric: true },
            ]}
          />
        </Card>

        <Card title="Mais postos a dar" subtitle="carregaram no play">
          <TitleTable
            items={stats.top_played}
            empty="Ninguém carregou no play neste período."
            columns={[
              { key: 'title', label: 'Título' },
              { key: 'plays', label: 'Plays', numeric: true },
              { key: 'visitors', label: 'Pessoas', numeric: true },
            ]}
          />
        </Card>

        <Card title="Mais tempo visto" subtitle="acumulado de sempre" wide>
          <TitleTable
            items={stats.top_watched}
            empty="Ainda ninguém viu nada."
            columns={[
              { key: 'title', label: 'Título' },
              { key: 'content_type', label: 'Tipo' },
              { key: 'hours', label: 'Horas', numeric: true, render: r => hours(r.hours) },
              { key: 'users', label: 'Pessoas', numeric: true },
              { key: 'finished', label: 'Até ao fim', numeric: true },
            ]}
          />
        </Card>

        <Card title="Mais pesquisado">
          <TitleTable
            items={stats.top_searches}
            empty="Sem pesquisas neste período."
            columns={[
              { key: 'query', label: 'Pesquisa' },
              { key: 'searches', label: 'Vezes', numeric: true },
            ]}
          />
        </Card>

        <Card title="Contas" subtitle={`${num(stats.anonymous_visitors)} visitantes sem conta`} wide>
          <TitleTable
            items={stats.users}
            empty="Sem contas."
            columns={[
              {
                key: 'username', label: 'Conta',
                render: r => (
                  <span className="dash-user">
                    {r.display_name || r.username}
                    {r.is_admin ? <em className="dash-admin-tag">admin</em> : null}
                  </span>
                ),
              },
              { key: 'last_seen', label: 'Visto', render: r => timeAgo(r.last_seen) },
              { key: 'sessions', label: 'Visitas', numeric: true },
              { key: 'events', label: 'Acções', numeric: true },
              { key: 'watch_hours', label: 'Horas', numeric: true, render: r => hours(r.watch_hours) },
              { key: 'favorites', label: 'Favoritos', numeric: true },
              { key: 'watchlist', label: 'Watchlist', numeric: true },
              { key: 'ratings', label: 'Notas', numeric: true },
              {
                key: 'actions', label: '', numeric: true,
                render: r => <DeleteUserButton user={r} onDeleted={handleDeleted} />,
              },
            ]}
          />
        </Card>

        <Card title="Últimas acções" subtitle="da mais recente à primeira · faz scroll para ver mais" wide>
          <RecentFeed key={reload} />
          <p className="dash-credit">
            Localização aproximada dos IPs por{' '}
            <a href="https://db-ip.com" target="_blank" rel="noopener noreferrer">DB-IP</a>
          </p>
        </Card>
      </div>
    </div>
  );
}

export default AdminPanel;
