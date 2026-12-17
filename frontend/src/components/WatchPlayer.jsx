import { useEffect, useState, useRef } from 'react';
import { getTmdbId, getAnimeId, getTvSeasons, getTvEpisodes, saveWatchProgress } from '../api';

const PROGRESS_PREFIX = 'vidking_progress_';
const PROVIDER_KEY = 'watch_provider';
// Guardado à parte: os servidores de anime não servem filmes nem séries, por isso
// uma escolha feita num anime não pode arrastar-se para o resto (e vice-versa).
const ANIME_PROVIDER_KEY = 'watch_provider_anime';
const ADBLOCK_TIP_KEY = 'watch_adblock_tip_dismissed';

// Os anúncios vêm de dentro do iframe, que é de outro domínio: a página não lhes
// toca, e o `sandbox` os servidores detetam (ver em baixo). Quem os corta é o
// browser de quem vê — por isso a dica diz qual usar no aparelho em que está.
function adblockAdvice() {
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) {
    return 'No iPhone/iPad, o Brave corta os anúncios e popups destes servidores.';
  }
  if (/Android/i.test(ua)) {
    return 'No Android, abre no Firefox com o uBlock Origin (ou no Brave) para cortar anúncios e popups.';
  }
  return 'Para cortar anúncios e popups: uBlock Origin no Firefox, uBO Lite no Chrome/Edge, ou o Brave.';
}
const DUB_KEY = 'watch_anime_dub';
const THEME = 'a855f7';

// No `sandbox` on the frame, however tempting: dropping `allow-popups` does
// block these hosts' pop-unders, but they check for it and refuse to play at
// all — vidlink puts up "Please Disable Sandbox", vidking "Iframe Sandbox
// Detected". Blocking their ads has to happen outside the page (uBlock Origin,
// or DNS filtering for the whole house), where they can't detect it.

// Watchdog. These hosts move domain or die often, and a frame pointing at a
// dead one still fires `load` (on the browser's own error page), so liveness is
// judged by two independent signals instead: whether the host answers a request
// at all, and whether the embedded player has posted us anything. Only when
// both say no do we swap servers by ourselves — silence alone can just mean the
// user hasn't pressed play yet.
const REACH_TIMEOUT_MS = 10000;   // give up on the reachability request
const DEAD_TIMEOUT_MS = 15000;    // unreachable + silent by now => dead server
const STALL_TIMEOUT_MS = 30000;   // reachable but silent => offer a way out

// Cada provider expõe:
//   origins      — origens aceites nos postMessage (um deles redirecciona de domínio)
//   build        — o URL do embed
//   emitsEvents  — se manda posição/duração; sem isso o "Currently Watching" e as
//                  horas vistas deixam de contar nesse servidor
//   parseEvent   — cada um manda o payload numa forma diferente
//   noAnime      — medido, não presumido: o vixsrc devolve 404 em títulos de anime
//   animeOnly    — indexa por AniList; nunca serve filmes nem séries normais
//
// A ordem foi decidida por medição (23/08/2026, revista a 26/09/2026): cada
// candidato foi aberto num iframe real, com clique no play, e mediu-se o vídeo a
// correr, a duração do ficheiro, os popups abertos e as mensagens recebidas.
//
// Duas condições sem as quais a medição mente, e que custaram a descobrir: estes
// hosts detectam headless (nenhum mostra imagem), e recusam-se a tocar num iframe
// cuja página tenha origem nula — o teste tem de ser servido de um http:// real.
// Medições anteriores sem isto davam "ecrã preto" a servidores que funcionam.

// Formato mais comum: { type: 'PLAYER_EVENT', data: { event, currentTime, ... } }.
// O vidking manda exactamente esta forma mas serializada em texto — sem este
// JSON.parse o progresso dele era descartado em silêncio (era o que acontecia).
function parseStandardEvent(msg) {
  if (typeof msg === 'string') {
    if (msg[0] !== '{') return null;
    try { msg = JSON.parse(msg); } catch { return null; }
  }
  if (!msg || msg.type !== 'PLAYER_EVENT') return null;
  return msg.data || null;
}

// O vixsrc aninha o payload noutro sítio: { type: 'PLAYER_EVENT', event: { ... } }
function parseVixsrcEvent(msg) {
  if (typeof msg === 'string') {
    if (msg[0] !== '{') return null;
    try { msg = JSON.parse(msg); } catch { return null; }
  }
  if (!msg || msg.type !== 'PLAYER_EVENT') return null;
  return msg.event || null;
}

function asObject(msg) {
  if (typeof msg === 'string') {
    if (msg[0] !== '{') return null;
    try { return JSON.parse(msg); } catch { return null; }
  }
  return msg && typeof msg === 'object' ? msg : null;
}

// O anixo manda o evento em cima, sem invólucro:
//   { event: 'timeupdate', currentTime, duration, source: 'jwplayer' }
function parseAnixoEvent(msg) {
  const m = asObject(msg);
  if (!m || m.source !== 'jwplayer' || !m.event) return null;
  return m;
}

// O megavid manda texto, em duas formas, e ambas trazem a posição:
//   { channel: 'kisskh', event: 'time', time, duration }   ← o `channel` é deles
//   { type: 'watching-log', currentTime, duration }
function parseMegavidEvent(msg) {
  const m = asObject(msg);
  if (!m) return null;
  if (m.type === 'watching-log') {
    return { event: 'timeupdate', currentTime: m.currentTime, duration: m.duration };
  }
  if (!m.event) return null;
  return { event: m.event, currentTime: m.time, duration: m.duration };
}

// O aniembed embrulha tudo em eventos nomeados; só o `progress` traz posição.
function parseAniembedEvent(msg) {
  const m = asObject(msg);
  if (!m || m.source !== 'aniembed' || m.type !== 'event') return null;
  const d = m.data || {};
  if (m.name === 'ended') return { event: 'ended', currentTime: d.currentTime, duration: d.duration };
  if (m.name !== 'progress') return null;
  return { event: 'timeupdate', currentTime: d.currentTime, duration: d.duration };
}

// Servidores de anime. Indexam por AniList, onde cada temporada é uma entrada com
// episódios a começar no 1 — por isso recebem `anilistId`/`animeEpisode` do
// backend (ver `anime_ids.py`) em vez do par temporada/episódio do TMDB.
//
// O que se ganha com isto, medido em 8 títulos + um dub + Frieren S2 + JJK S3:
// pelo caminho TMDB o Demon Slayer S1E1 dava um clip de 2:21 rotulado "S1 E1", e
// a S2 do Frieren e a S3 do JJK davam ecrã preto em todos os servidores. Por
// AniList tocam os episódios certos, em 1080p.
//
// Aviso para quem vier depois: todos servem a mesma biblioteca (a do HiAnime, que
// fechou em Março de 2026 e sobrevive como Anikoto). Ter quatro protege contra um
// deles cair, não contra a biblioteca cair.
const ANIME_PROVIDERS = [
  {
    id: 'tryembed',
    label: 'TryEmbed (1080p, menos anúncios)',
    origins: ['https://tryembed.us.cc'],
    animeOnly: true,
    emitsEvents: true,
    parseEvent: parseStandardEvent,
    // 12/12 nos títulos testados, e o único que abriu um popup em vez de quatro.
    // Manda PLAYER_EVENT a cada 100ms, por isso o tempo visto conta ao segundo.
    build: ({ anilistId, animeEpisode, dub, progressSec }) => {
      // Sem `autoNext`: o salto de episódio é feito por nós (ver `goToEpisode`).
      // Deixá-lo ao player de dentro trocava o episódio sem nos dizer — o S:E
      // em cima ficava no episódio antigo e o tempo visto ia para o número
      // errado, porque aqui os episódios contam-se por AniList.
      const params = new URLSearchParams({ autoplay: 'true' });
      if (progressSec > 5) params.set('startAt', String(Math.floor(progressSec)));
      return `https://tryembed.us.cc/embed/anime/${anilistId}/${animeEpisode}/${dub ? 'dub' : 'sub'}?${params}`;
    },
  },
  {
    id: 'megavid',
    label: 'MegaVid (1080p, sub e dub)',
    origins: ['https://megavid.buzz'],
    animeOnly: true,
    emitsEvents: true,
    parseEvent: parseMegavidEvent,
    // Também 12/12, e o único que acertou no Jujutsu Kaisen S1 quando o anixo falhou.
    build: ({ anilistId, animeEpisode, dub }) =>
      `https://megavid.buzz/ani/${anilistId}/${animeEpisode}/${dub ? 'dub' : 'sub'}?autoplay=true`,
  },
  {
    id: 'anixo',
    label: 'Anixo (1080p estável, só legendado)',
    origins: ['https://anixo.buzz'],
    animeOnly: true,
    emitsEvents: true,
    parseEvent: parseAnixoEvent,
    // O mais consistente em 1080p (7 de 8 títulos), mas falhou o dub e o JJK S1,
    // e por isso não fica à frente. Salta genérico e encerramento sozinho.
    build: ({ anilistId, animeEpisode, dub }) => {
      const params = new URLSearchParams({
        track: dub ? 'dub' : 'sub', autoSkipIntro: '1', autoSkipOutro: '1',
      });
      return `https://anixo.buzz/embed/ani/${anilistId}/${animeEpisode}?${params}`;
    },
  },
  {
    id: 'aniembed',
    label: 'AniEmbed (legendas nomeadas, mais anúncios)',
    origins: ['https://aniembed.se'],
    animeOnly: true,
    emitsEvents: true,
    parseEvent: parseAniembedEvent,
    // Último dos quatro: cobertura mais baixa e foi o único onde apanhei uma rede
    // de anúncios a sério (AdCash). Fica porque é o que expõe a faixa de legendas
    // com nome e os tempos de genérico como capítulos.
    build: ({ anilistId, animeEpisode, dub, progressSec }) => {
      const params = new URLSearchParams({ lang: dub ? 'dub' : 'sub', autoplay: '1' });
      if (progressSec > 5) params.set('t', String(Math.floor(progressSec)));
      return `https://aniembed.se/e/${anilistId}/${animeEpisode}?${params}`;
    },
  },
];

const PROVIDERS = [
  ...ANIME_PROVIDERS,
  {
    id: 'vixsrc',
    label: 'VixSrc (720p, sem anúncios)',
    origins: ['https://vixsrc.to'],
    emitsEvents: true,
    parseEvent: parseVixsrcEvent,
    noAnime: true,
    build: ({ tmdbId, isSeries, season, episode, progressSec }) => {
      // `lang=en` é o que o próprio player deles usa internamente (o áudio vem
      // como rendition=eng); `startAt` foi confirmado a sério — pedindo 600, os
      // eventos de progresso começam a chegar a 600.
      const params = new URLSearchParams({ lang: 'en', autoplay: 'true' });
      if (progressSec > 5) params.set('startAt', String(Math.floor(progressSec)));
      if (isSeries) {
        return `https://vixsrc.to/tv/${tmdbId}/${season}/${episode}?${params}`;
      }
      return `https://vixsrc.to/movie/${tmdbId}?${params}`;
    },
  },
  {
    id: 'vidrock',
    label: 'VidRock (último recurso)',
    origins: ['https://vidrock.net'],
    // Não manda nada: toca bem, mas o tempo visto não conta enquanto se usa este.
    emitsEvents: false,
    parseEvent: parseStandardEvent,
    build: ({ tmdbId, isSeries, season, episode }) => {
      // Sem parâmetros de propósito: os únicos que testei ou não fazem nada ou
      // não são verificáveis, e um parâmetro a mais pode partir um URL que funciona.
      if (isSeries) {
        return `https://vidrock.net/tv/${tmdbId}/${season}/${episode}`;
      }
      return `https://vidrock.net/movie/${tmdbId}`;
    },
  },
  {
    id: 'videasy',
    label: 'Videasy (1080p, a melhor imagem, sem legendas)',
    // `player.videasy.net` faz 301 para `player.videasy.to`, e as mensagens chegam
    // do domínio onde aterrou — sem os dois na lista, o progresso era descartado
    // em silêncio. Mesmo caso do vidfast (.pro → .vc).
    origins: ['https://player.videasy.net', 'https://player.videasy.to'],
    // Manda, sim: 250-340 mensagens em 45s. O `emitsEvents: false` de antes vinha
    // de uma medição feita em `about:blank`, onde ele nem chegava a arrancar.
    emitsEvents: true,
    parseEvent: parseStandardEvent,
    // Desceu na ordem apesar da melhor imagem (1080p, ~48 MB): serviu **zero**
    // faixas de legenda no Inception e no Breaking Bad.
    build: ({ tmdbId, isSeries, season, episode }) => {
      if (isSeries) {
        return `https://player.videasy.to/tv/${tmdbId}/${season}/${episode}`;
      }
      return `https://player.videasy.to/movie/${tmdbId}`;
    },
  },
  {
    id: 'vidfast',
    label: 'VidFast (EN subs)',
    // vidfast.pro 301s to vidfast.vc, so the player's messages arrive from the
    // domain it landed on: both have to be accepted or progress is lost.
    origins: ['https://vidfast.pro', 'https://vidfast.vc'],
    emitsEvents: true,
    parseEvent: parseStandardEvent,
    build: ({ tmdbId, isSeries, season, episode, progressSec }) => {
      const params = new URLSearchParams({ theme: THEME, autoPlay: 'true' });
      if (progressSec > 5) params.set('startAt', String(Math.floor(progressSec)));
      if (isSeries) {
        params.set('nextButton', 'true');   // sem `autoNext`: o salto é nosso
        return `https://vidfast.pro/tv/${tmdbId}/${season}/${episode}?${params}`;
      }
      return `https://vidfast.pro/movie/${tmdbId}?${params}`;
    },
  },
  {
    id: 'vidlink',
    label: 'VidLink (1080p, legendas, progresso)',
    origins: ['https://vidlink.pro'],
    emitsEvents: true,
    parseEvent: parseStandardEvent,
    build: ({ tmdbId, isSeries, season, episode, progressSec }) => {
      // Sem `autoplay`: os browsers só deixam um vídeo arrancar sozinho se
      // arrancar SEM SOM, e era por isso que este abria mudo e obrigava a ir
      // ligar o som lá abaixo. Sem autoplay, o play é um clique da pessoa — e um
      // clique da pessoa traz som. Fica um clique na mesma, mas no sítio certo.
      const params = new URLSearchParams({ primaryColor: THEME });
      if (progressSec > 5) params.set('startAt', String(Math.floor(progressSec)));
      if (isSeries) {
        return `https://vidlink.pro/tv/${tmdbId}/${season}/${episode}?${params}`;
      }
      return `https://vidlink.pro/movie/${tmdbId}?${params}`;
    },
  },
  {
    // O vidking saiu daqui a 26/09/2026: `vidking.net` e `www.vidking.net` deixaram
    // de ter registo DNS (não é o host em baixo — o `dig` vem vazio em 8.8.8.8 e
    // 1.1.1.1). Era o que tinha melhor imagem; não há sucessor.
    id: 'viduki',
    label: 'Viduki (1080p, muitas legendas, sem popups)',
    origins: ['https://viduki.net', 'https://www.viduki.net'],
    emitsEvents: true,
    parseEvent: parseStandardEvent,
    // Entrou no lugar do vidking. Mediu 202 faixas de legenda (inglês incluído) e
    // foi o único que não abriu um único popup em 45s. O `/1/` é o back-end dele
    // de multi-servidor; os outros três são multi-língua, multi-embed e premium.
    build: ({ tmdbId, isSeries, season, episode }) => {
      if (isSeries) return `https://viduki.net/1/tv/${tmdbId}/${season}/${episode}`;
      return `https://viduki.net/1/movie/${tmdbId}`;
    },
  },
];

// Ordem normal, medida a 26/09/2026 em Inception (148m) e Breaking Bad S1E1 (58m),
// 45s de reprodução cada, num browser a sério. Todos serviram a duração certa —
// o problema de conteúdo trocado é só do anime. O que os separa é legendas e
// publicidade, por esta ordem:
//   vidlink  1080p · 8-15 faixas com inglês · 1 popup      → continua a liderar
//   viduki   1080p · 202 faixas com inglês  · 0 popups     → entrou, no lugar do vidking
//   videasy  1080p (a melhor imagem) · 0 faixas · 4 popups → desce: não deu legendas
//   vidnest  1080p · 16-47 faixas · 7 popups
//   vixsrc    720p · 1 faixa, sem inglês (é italiano: `?lang=` só aceita `it`)
//   vidrock  1080p · 0 faixas · AdCash próprio
//   vidfast  não tocou nada nas duas tentativas, e abriu 6 popups → último
// Regra, como antes: quem tem mais anúncios não fica à frente. Legendas em inglês
// passaram a contar tanto como a imagem.
const DEFAULT_ORDER = ['vidlink', 'viduki', 'videasy', 'vixsrc', 'vidrock', 'vidfast'];

// Anime, por ordem do melhor. 12 combinações por servidor: 8 títulos (Demon Slayer,
// Attack on Titan, Frieren, Jujutsu Kaisen, Chainsaw Man, Spy×Family, Dandadan,
// Solo Leveling), um dub, a S2 do Frieren e a S3 do JJK (de 2026):
//   tryembed  12/12 · 1080p · 1 popup  · progresso a cada 100ms  → o melhor
//   megavid   12/12 · 1080p · 3-5 popups · acertou o JJK S1 que o anixo falhou
//   anixo     10/12 · o 1080p mais estável, mas sem dub
//   aniembed   6/8  · legendas nomeadas e capítulos de genérico, mas AdCash
// Os quatro só entram quando há AniList id. Sem ele ficam de fora e o anime cai
// nos servidores de TMDB, que é o que havia antes — mau, mas melhor que nada.
const ANIME_ORDER = ['tryembed', 'megavid', 'anixo', 'aniembed'];

// Os de TMDB continuam a servir de rede para anime não mapeado, na ordem em que
// se portaram melhor nos títulos de anime testados.
const ANIME_FALLBACK_ORDER = ['vidlink', 'videasy', 'viduki', 'vidrock', 'vixsrc'];

function orderedProviders(isAnime, hasAnilist = false) {
  if (isAnime) {
    const order = hasAnilist
      ? [...ANIME_ORDER, ...ANIME_FALLBACK_ORDER]
      : ANIME_FALLBACK_ORDER;
    return order
      .map(id => PROVIDERS.find(p => p.id === id))
      .filter(p => p && !(p.noAnime && !p.animeOnly));
  }
  const rank = id => {
    const i = DEFAULT_ORDER.indexOf(id);
    return i === -1 ? DEFAULT_ORDER.length : i;
  };
  return PROVIDERS.filter(p => !p.animeOnly).sort((a, b) => rank(a.id) - rank(b.id));
}

// Normaliza os nomes de evento entre players: uns usam time/complete,
// outros timeupdate/ended.
function normalizeEvent(ev) {
  if (ev === 'time') return 'timeupdate';
  if (ev === 'complete') return 'ended';
  return ev;
}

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

function readSavedProvider(isAnime, hasAnilist) {
  const id = localStorage.getItem(isAnime ? ANIME_PROVIDER_KEY : PROVIDER_KEY);
  const available = orderedProviders(isAnime, hasAnilist);
  // A escolha guardada manda, desde que o servidor ainda sirva o que se vai abrir:
  // os de anime não têm filmes, e os de TMDB não servem anime por AniList.
  const saved = available.find(p => p.id === id);
  return (saved || available[0]).id;
}

// A host that has moved, died or been blocked at DNS level fails outright here.
// The response is opaque and we don't care what's in it — only that it answered.
function probeReachable(url, signal) {
  return fetch(url, { mode: 'no-cors', cache: 'no-store', credentials: 'omit', signal })
    .then(() => true)
    .catch(() => false);
}

function WatchPlayer({ movie, onClose }) {
  const isSeries = movie.content_type === 'series' || movie.content_type === 'anime';
  const isAnime = movie.content_type === 'anime';

  // Resume point: this device's localStorage, falling back to progress carried
  // on the movie object (e.g. opened from "Currently Watching").
  const [initial] = useState(() => {
    // An explicit episode pick (e.g. from the detail modal) wins over any saved
    // resume point; otherwise fall back to localStorage, then to the movie object.
    const base = movie.forceEpisode
      ? { season: movie.season, episode: movie.episode, currentTime: 0 }
      : readSavedProgress(movie.imdb_id) || {
          season: movie.season,
          episode: movie.episode,
          currentTime: movie.position_sec,
        };
    return {
      season: base?.season || 1,
      episode: base?.episode || 1,
      currentTime: base?.currentTime || 0,
    };
  });

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [embedUrl, setEmbedUrl] = useState(null);
  const [providerId, setProviderId] = useState(() => readSavedProvider(isAnime, true));
  const [resolved, setResolved] = useState(null);       // { tmdb_id, media_type }
  // Anime: AniList id + número do episódio dentro dessa entrada. `undefined`
  // enquanto não se sabe, `null` quando o título não está mapeado.
  const [anime, setAnime] = useState(isAnime ? undefined : null);
  const [dub, setDub] = useState(() => localStorage.getItem(DUB_KEY) === '1');
  const [showAdblockTip, setShowAdblockTip] = useState(() => !localStorage.getItem(ADBLOCK_TIP_KEY));
  const dismissAdblockTip = () => {
    localStorage.setItem(ADBLOCK_TIP_KEY, '1');
    setShowAdblockTip(false);
  };
  const [seasons, setSeasons] = useState([]);            // [{ season_number, name, episode_count }]
  const [episodes, setEpisodes] = useState([]);          // episodes of browseSeason
  const [season, setSeason] = useState(initial.season);      // now playing
  const [episode, setEpisode] = useState(initial.episode);   // now playing
  const [browseSeason, setBrowseSeason] = useState(initial.season);  // shown in the panel
  const [showEpisodes, setShowEpisodes] = useState(false);
  // Where the next mount of the frame should start, kept current so remounting
  // the player (server fallback, ad blocking toggled) doesn't lose the place.
  const [resume, setResume] = useState({
    season: initial.season, episode: initial.episode, at: initial.currentTime,
  });

  // O mapeamento só serve para o episódio que o pediu: enquanto a conversão do
  // episódio novo não chega, isto é null e o frame não remonta com o id antigo.
  const animeIds = (anime && anime.anilistId
    && anime.forSeason === season && anime.forEpisode === episode) ? anime : null;
  // Já se sabe que este título não está mapeado — não vale a pena esperar mais.
  const animeUnmapped = !!anime && !anime.anilistId
    && anime.forSeason === season && anime.forEpisode === episode;

  const [deadNotice, setDeadNotice] = useState(null);   // null | {} | { exhausted: true }
  // Ecrã cheio: `isFullscreen` só é verdade quando o elemento em ecrã cheio é o
  // NOSSO contentor — é esse que sobrevive à troca de episódio.
  const [isFullscreen, setIsFullscreen] = useState(false);
  // Houve troca de episódio que obrigou a sair do ecrã cheio (porque o ecrã cheio
  // era do iframe): oferece-se a volta, que daí para a frente já aguenta.
  const [offerFullscreen, setOfferFullscreen] = useState(false);

  const lastWriteRef = useRef(0);
  // Backend watch-progress tracking: accumulate real watched time from sane
  // timeupdate deltas, then flush to the server (throttled) so the "Currently
  // Watching" section and the hours-watched stat stay accurate.
  const lastTimeRef = useRef(initial.currentTime);
  const pendingWatchedRef = useRef(0);
  const lastServerFlushRef = useRef(0);
  const latestStateRef = useRef({
    currentTime: initial.currentTime, duration: 0,
    season: initial.season, episode: initial.episode,
  });

  // Watchdog bookkeeping for the current frame attempt.
  const frameRef = useRef(null);
  const frameWrapRef = useRef(null);
  // Alguns players mandam 'ended' mais que uma vez; sem esta janela o segundo
  // saltava outro episódio.
  const lastAdvanceRef = useRef(0);
  // A lista de temporadas é lida dentro do handler de mensagens, que não volta a
  // ser registado quando ela chega — por isso vive também num ref.
  const seasonsRef = useRef([]);
  const signalRef = useRef(false);      // the embedded player has posted us something
  const touchedRef = useRef(false);     // the user clicked inside the frame
  const triedRef = useRef(new Set([providerId]));   // servers the fallback already burned

  // Ecrã cheio e troca de iframe, medido num Chrome a sério (headless e com
  // janela), porque aqui a intuição engana:
  //
  //  - Quem pede ecrã cheio pelos controlos DENTRO do iframe põe o próprio
  //    iframe como elemento em ecrã cheio. Trocar o `src` nesse estado sai do
  //    ecrã cheio E deixa o Chrome preso: o pedido seguinte feito de dentro do
  //    iframe não pega, e só um recarregar da página o desbloqueia.
  //  - Sair do ecrã cheio ANTES de trocar o iframe evita esse bloqueio — a
  //    seguir volta a entrar-se em ecrã cheio normalmente.
  //  - Se o elemento em ecrã cheio for o nosso contentor, trocar o iframe lá
  //    dentro MANTÉM o ecrã cheio. É por isso que existe o botão de ecrã cheio
  //    da app: o que se ganha com ele é o episódio seguinte entrar sem sair do
  //    ecrã cheio.
  //  - Não há atalho: `requestFullscreen` sem um clique do utilizador NESTA
  //    página é sempre recusado ("Permissions check failed"), mesmo já estando em
  //    ecrã cheio. Passar o ecrã cheio do iframe para o contentor por nossa
  //    conta, quando o episódio acaba, é impossível.
  const fullscreenNow = () => document.fullscreenElement || document.webkitFullscreenElement || null;

  // Sai do ecrã cheio quando ele é do iframe, e devolve `true` se ficámos mesmo
  // fora dele (para oferecer a volta num clique). Em ecrã cheio encadeado — o
  // nosso contentor e o iframe por cima — cada saída tira uma camada; ao chegar
  // ao contentor pára, porque esse aguenta a troca.
  const leaveFrameFullscreen = async () => {
    const wrap = frameWrapRef.current;
    for (let i = 0; i < 3; i++) {
      const active = fullscreenNow();
      if (!active || active === wrap) break;
      try {
        const exit = document.exitFullscreen || document.webkitExitFullscreen;
        await exit.call(document);
      } catch { break; }
    }
    return !fullscreenNow();
  };

  const toggleFullscreen = () => {
    setOfferFullscreen(false);
    const wrap = frameWrapRef.current;
    if (fullscreenNow()) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      try { const p = exit.call(document); if (p && p.catch) p.catch(() => {}); } catch {}
      return;
    }
    const request = wrap && (wrap.requestFullscreen || wrap.webkitRequestFullscreen);
    if (!request) return;
    try {
      const p = request.call(wrap);
      if (p && p.catch) p.catch(() => {});
    } catch {}
  };

  // Pin the resume point to wherever playback is right now, before something
  // remounts the frame.
  const captureResume = () => {
    const live = latestStateRef.current;
    setResume({ season, episode, at: live.currentTime || 0 });
  };

  // Move to the next untried server. This is a fallback, not a preference, so
  // it deliberately doesn't overwrite the saved provider choice.
  const advanceProvider = async () => {
    const next = orderedProviders(isAnime, !!animeIds).find(p => !triedRef.current.has(p.id));
    if (!next) return false;
    triedRef.current.add(next.id);
    captureResume();
    setOfferFullscreen(await leaveFrameFullscreen());
    setDeadNotice(null);
    setProviderId(next.id);
    return true;
  };

  const flushProgress = (extraDelta = 0) => {
    if (!localStorage.getItem('token')) return;
    const { currentTime, duration, season, episode } = latestStateRef.current;
    const delta = pendingWatchedRef.current + extraDelta;
    pendingWatchedRef.current = 0;
    lastServerFlushRef.current = Date.now();
    saveWatchProgress({
      imdb_id: movie.imdb_id,
      content_type: movie.content_type || 'movie',
      title: movie.title,
      poster_url: movie.poster_url || null,
      year: movie.year || null,
      position_sec: currentTime || 0,
      duration_sec: duration || 0,
      season: season ?? null,
      episode: episode ?? null,
      watched_delta: delta,
    }).catch(() => {});
  };

  // Jump to another episode: credit the time watched on the current one, reset
  // the trackers, and persist the new position so resume points at it.
  const goToEpisode = async (s, e) => {
    flushProgress();
    lastTimeRef.current = 0;
    // Só espera quando há mesmo ecrã cheio do iframe para desfazer; com o ecrã
    // cheio no contentor (ou sem ecrã cheio) isto não trava nada.
    const lostFullscreen = await leaveFrameFullscreen();
    setSeason(s);
    setEpisode(e);
    setResume({ season: s, episode: e, at: 0 });
    setDeadNotice(null);
    setOfferFullscreen(lostFullscreen);
    latestStateRef.current = { currentTime: 0, duration: 0, season: s, episode: e };
    saveProgress(movie.imdb_id, { currentTime: 0, duration: 0, season: s, episode: e, updatedAt: Date.now() });
  };

  // O episódio seguinte, pelas contagens do TMDB: dentro da temporada enquanto
  // houver episódios, e depois o primeiro da temporada seguinte. `null` no último
  // episódio da última temporada — é aí, e só aí, que a série acaba.
  const nextEpisodeAfter = (s, e) => {
    const list = seasonsRef.current;
    const i = list.findIndex(x => x.season_number === s);
    if (i === -1) return null;
    if (e < list[i].episode_count) return { season: s, episode: e + 1 };
    const next = list[i + 1];
    return next ? { season: next.season_number, episode: 1 } : null;
  };

  useEffect(() => { seasonsRef.current = seasons; }, [seasons]);

  // 1. Resolve the IMDb ID to a TMDB id + media type.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setResolved(null);
    getTmdbId(movie.imdb_id)
      .then(data => { if (!cancelled) setResolved(data); })
      .catch(err => { if (!cancelled) { setError(err.message || 'Failed to load player'); setLoading(false); } });
    return () => { cancelled = true; };
  }, [movie.imdb_id]);

  // 1b. (Anime) converter o episódio para coordenadas AniList. Corre a cada
  // mudança de episódio porque o AniList parte a série por temporadas: passar do
  // episódio 28 para o 29 do Frieren muda de entrada, não só de número.
  useEffect(() => {
    if (!isAnime) return;
    let cancelled = false;
    getAnimeId(movie.imdb_id, season, episode)
      .then(data => {
        if (cancelled) return;
        // Guarda-se a que episódio isto corresponde: saltar de episódio dispara
        // outra conversão, e sem esta marca o frame remontava entretanto com o
        // AniList id do episódio anterior — que noutra temporada é outra série.
        setAnime(data.anilist_id
          ? { anilistId: data.anilist_id, episode: data.episode, forSeason: season, forEpisode: episode }
          : { anilistId: null, forSeason: season, forEpisode: episode });
      })
      .catch(() => {
        if (!cancelled) setAnime({ anilistId: null, forSeason: season, forEpisode: episode });
      });
    return () => { cancelled = true; };
  }, [isAnime, movie.imdb_id, season, episode]);

  // Um servidor de anime deixa de servir se o título não estiver mapeado (e ao
  // contrário, um de TMDB não devia estar à frente quando há AniList id).
  useEffect(() => {
    if (!isAnime || (!animeIds && !animeUnmapped)) return;
    const available = orderedProviders(true, !!animeIds);
    if (!available.some(p => p.id === providerId)) {
      triedRef.current = new Set([available[0].id]);
      setProviderId(available[0].id);
    }
  }, [isAnime, animeIds, animeUnmapped, providerId]);

  // 2. (Series) load the season list, then the current season's episodes.
  useEffect(() => {
    if (!resolved || !(resolved.media_type === 'tv' || isSeries)) return;
    let cancelled = false;
    getTvSeasons(movie.imdb_id)
      .then(data => { if (!cancelled) setSeasons(data.seasons || []); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [resolved, isSeries, movie.imdb_id]);

  useEffect(() => {
    if (!seasons.length) return;
    let cancelled = false;
    setEpisodes([]);
    getTvEpisodes(movie.imdb_id, browseSeason)
      .then(data => { if (!cancelled) setEpisodes(data.episodes || []); })
      .catch(() => { if (!cancelled) setEpisodes([]); });
    return () => { cancelled = true; };
  }, [browseSeason, seasons, movie.imdb_id]);

  // 3. Build the embed URL whenever the source/episode/provider changes. Only
  // resume at the saved time on the episode we opened on; manual jumps start at 0.
  useEffect(() => {
    if (!resolved) return;
    // Em anime, esperar pela conversão: montar o frame antes dela abriria no
    // servidor errado e o utilizador via o ecrã piscar.
    if (isAnime && !animeIds && !animeUnmapped) return;
    const provider = PROVIDERS.find(p => p.id === providerId) || orderedProviders(isAnime, !!animeIds)[0];
    if (provider.animeOnly && !animeIds) return;
    const atResume = season === resume.season && episode === resume.episode;
    setEmbedUrl(provider.build({
      tmdbId: resolved.tmdb_id,
      isSeries: resolved.media_type === 'tv' || isSeries,
      season,
      episode,
      anilistId: animeIds?.anilistId,
      animeEpisode: animeIds?.episode,
      dub,
      progressSec: atResume ? resume.at : 0,
    }));
    setLoading(false);
  }, [resolved, season, episode, providerId, isSeries, resume, isAnime, animeIds, animeUnmapped, dub]);

  // 4. Watchdog for the frame we just mounted. Switching server behind the
  // user's back is only safe when both signals agree the source is dead: the
  // host didn't answer at all, and the player never said a word. A host that
  // answers but stays quiet is ambiguous — it may just be waiting to be told to
  // play — so that case only offers a way out instead of taking one.
  useEffect(() => {
    if (!embedUrl || loading || error) return;
    signalRef.current = false;
    touchedRef.current = false;

    let cancelled = false;
    let reachable = true;   // assume the best until the probe says otherwise
    const control = new AbortController();
    const abortProbe = setTimeout(() => control.abort(), REACH_TIMEOUT_MS);
    probeReachable(embedUrl, control.signal).then(ok => { if (!cancelled) reachable = ok; });

    const timers = [
      setTimeout(() => {
        if (cancelled || signalRef.current || reachable) return;
        advanceProvider().then(ok => { if (!ok) setDeadNotice({ exhausted: true }); });
      }, DEAD_TIMEOUT_MS),
      setTimeout(() => {
        if (cancelled || signalRef.current) return;
        // Quem nunca manda nada nunca daria sinal de vida: o aviso seria sempre
        // falso alarme, por isso nesses só resta o utilizador decidir.
        if (!(PROVIDERS.find(p => p.id === providerId) || {}).emitsEvents) return;
        setDeadNotice({});
      }, STALL_TIMEOUT_MS),
    ];

    return () => {
      cancelled = true;
      control.abort();
      clearTimeout(abortProbe);
      timers.forEach(clearTimeout);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embedUrl, providerId, loading, error]);

  // A click inside a cross-origin iframe blurs the page and focuses the frame:
  // the only signal we get that the user is actually interacting with a player.
  useEffect(() => {
    const handleBlur = () => {
      if (frameRef.current && document.activeElement === frameRef.current) {
        touchedRef.current = true;
      }
    };
    window.addEventListener('blur', handleBlur);
    return () => window.removeEventListener('blur', handleBlur);
  }, []);

  useEffect(() => {
    const provider = PROVIDERS.find(p => p.id === providerId) || PROVIDERS[0];
    const activeOrigins = provider.origins;
    const handleMessage = (event) => {
      if (!activeOrigins.includes(event.origin)) return;

      // Any message at all is a sign of life — these players chat well before
      // playback starts, so the watchdog stands down here rather than waiting
      // for a progress event that only arrives once someone presses play.
      if (!signalRef.current) {
        signalRef.current = true;
        setDeadNotice(null);
      }

      const payload = provider.parseEvent(event.data);
      if (!payload) return;

      const { currentTime, duration } = payload;
      const ev = normalizeEvent(payload.event);
      if (typeof currentTime !== 'number') return;

      // O par temporada/episódio é sempre o nosso, nunca o do payload: quem o
      // manda numera pela sua própria biblioteca (nos servidores de anime é a
      // contagem do AniList, onde cada temporada recomeça no 1), e aceitá-lo
      // gravava progresso no episódio errado.
      const { season, episode } = latestStateRef.current;
      latestStateRef.current = { currentTime, duration, season, episode };

      // Accumulate genuine watched time: only count forward jumps small enough
      // to be real playback (ignores seeks and the initial resume jump).
      const delta = currentTime - lastTimeRef.current;
      if (ev === 'timeupdate' && delta > 0 && delta < 60) {
        pendingWatchedRef.current += delta;
      }
      lastTimeRef.current = currentTime;

      // Fim do episódio: o salto para o seguinte é nosso. Assim o S:E no topo
      // acompanha, o tempo visto é creditado ao episódio certo, e o ecrã cheio
      // não se perde (`goToEpisode` passa o fullscreen para o contentor).
      //
      // O 'ended' não chega de todos os servidores, por isso chegar ao fim do
      // vídeo conta igual. O mínimo de duração deixa de fora anúncios e clips
      // curtos, que davam o "fim" em dois segundos.
      const atEnd = duration > 120 && currentTime >= duration - 2;
      if ((ev === 'ended' || atEnd) && isSeries && Date.now() - lastAdvanceRef.current > 5000) {
        const next = nextEpisodeAfter(season, episode);
        if (next) {
          lastAdvanceRef.current = Date.now();
          goToEpisode(next.season, next.episode);
          return;
        }
      }

      const now = Date.now();

      // Throttle localStorage writes (resume point) to every 5s
      if (!(ev === 'timeupdate' && now - lastWriteRef.current < 5000)) {
        lastWriteRef.current = now;
        saveProgress(movie.imdb_id, { currentTime, duration, season, episode, updatedAt: now });
      }

      // Flush to the server on meaningful events, or every 15s of playback
      if (ev === 'ended' || ev === 'pause' || now - lastServerFlushRef.current > 15000) {
        flushProgress();
      }
    };
    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('message', handleMessage);
      flushProgress();  // persist whatever's left when the player closes / switches server
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [movie.imdb_id, providerId]);

  // Quem manda no estado de ecrã cheio é o browser (o Escape e os controlos do
  // sistema também saem), por isso o ícone segue o evento e não o nosso clique.
  useEffect(() => {
    const onChange = () => {
      const active = document.fullscreenElement || document.webkitFullscreenElement;
      setIsFullscreen(!!active && active === frameWrapRef.current);
      if (active) setOfferFullscreen(false);
    };
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('webkitfullscreenchange', onChange);
    onChange();
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      document.removeEventListener('webkitfullscreenchange', onChange);
    };
  }, []);

  // A oferta de voltar ao ecrã cheio desaparece sozinha: passado este tempo já
  // não é o que a pessoa está a fazer.
  useEffect(() => {
    if (!offerFullscreen) return;
    const t = setTimeout(() => setOfferFullscreen(false), 15000);
    return () => clearTimeout(t);
  }, [offerFullscreen]);

  useEffect(() => {
    const handleKey = (e) => {
      // Em ecrã cheio, o Escape é para sair do ecrã cheio — o browser já faz
      // isso, e fechar o player em cima disso tirava o filme do ar num tiro só.
      if (e.key !== 'Escape') return;
      if (document.fullscreenElement || document.webkitFullscreenElement) return;
      onClose();
    };
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', handleKey);
    return () => {
      document.body.style.overflow = '';
      window.removeEventListener('keydown', handleKey);
    };
  }, [onClose]);

  const handleProviderChange = async (e) => {
    const id = e.target.value;
    captureResume();
    triedRef.current = new Set([id]);
    setDeadNotice(null);
    localStorage.setItem(isAnime ? ANIME_PROVIDER_KEY : PROVIDER_KEY, id);
    setOfferFullscreen(await leaveFrameFullscreen());
    setProviderId(id);
  };

  // Trocar entre legendado e dobrado recarrega o frame no mesmo sítio: o URL do
  // embed muda, e a posição é a mesma faixa de vídeo noutra língua.
  const toggleDub = async () => {
    captureResume();
    setOfferFullscreen(await leaveFrameFullscreen());
    setDub(v => {
      localStorage.setItem(DUB_KEY, v ? '0' : '1');
      return !v;
    });
  };

  const tryNextServer = () => {
    advanceProvider().then(ok => { if (!ok) setDeadNotice({ exhausted: true }); });
  };

  const activeProvider = PROVIDERS.find(p => p.id === providerId) || PROVIDERS[0];
  // No iPhone o ecrã cheio só existe para o elemento <video>, e esse está dentro
  // do iframe: pedi-lo para o contentor não faz nada, por isso não se mostra o
  // botão. Aí o ecrã cheio continua a ser o do player de dentro, como até aqui.
  const canFullscreen = document.fullscreenEnabled || document.webkitFullscreenEnabled || false;

  const toggleEpisodes = () => {
    setShowEpisodes(open => {
      if (!open) setBrowseSeason(season);  // reopen on the season we're watching
      return !open;
    });
  };

  const pickEpisode = (ep) => {
    goToEpisode(browseSeason, ep);
    setShowEpisodes(false);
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
            {seasons.length > 0 && (
              <button
                className={`watch-ep-btn${showEpisodes ? ' is-open' : ''}`}
                onClick={toggleEpisodes}
                aria-label="Episodes"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/>
                  <line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>
                </svg>
                <span>S{season}:E{episode}</span>
              </button>
            )}
            {/* Só em anime mapeado: os servidores de TMDB não têm faixa dobrada
                para trocar, e sem AniList id nenhum dos de anime está a servir. */}
            {isAnime && animeIds && (
              <button
                className="watch-dub"
                onClick={toggleDub}
                aria-pressed={dub}
                title={dub ? 'A ver dobrado — mudar para legendado' : 'A ver legendado — mudar para dobrado'}
              >
                {dub ? 'DUB' : 'SUB'}
              </button>
            )}
            <select
              className="watch-provider"
              value={providerId}
              onChange={handleProviderChange}
              aria-label="Streaming server"
            >
              {orderedProviders(isAnime, !!animeIds).map(p => (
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

        <div className="watch-frame" ref={frameWrapRef}>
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
              ref={frameRef}
              src={embedUrl}
              title={`Watch ${movie.title}`}
              // `*` allowlist so nested cross-origin players (VidFast embeds the
              // real video in an iframe from another domain) can go fullscreen.
              allow="autoplay *; fullscreen *; encrypted-media *; picture-in-picture *"
              allowFullScreen
              frameBorder="0"
            />
          )}

          {/* Dentro do frame de propósito: em ecrã cheio só se vê o que está cá
              dentro, e é este o botão que serve para sair. É também o único que
              deixa o episódio seguinte entrar sem sair do ecrã cheio. */}
          {/* Escondido com o painel de episódios aberto: o painel ocupa este canto
              e o botão ficava em cima do X dele. */}
          {!loading && !error && canFullscreen && !showEpisodes && (
            <button
              className={`watch-fs-btn${isFullscreen ? ' is-on' : ''}`}
              onClick={toggleFullscreen}
              aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
              title={isFullscreen ? 'Sair do ecrã cheio' : 'Ecrã cheio (mantém-se ao passar de episódio)'}
            >
              {isFullscreen ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M16 21v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/>
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"/>
                </svg>
              )}
            </button>
          )}

          {/* O ecrã cheio pedido pelos controlos de dentro do iframe não sobrevive
              à troca de episódio (o browser não deixa) — em vez de ficar por isso,
              volta-se num clique, e desse clique em diante já aguenta. */}
          {offerFullscreen && !isFullscreen && canFullscreen && (
            <button className="watch-fs-back" onClick={toggleFullscreen}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"/>
              </svg>
              <span>Voltar a ecrã cheio</span>
            </button>
          )}

          {!loading && !error && !deadNotice && !activeProvider.emitsEvents && (
            <p className="watch-hint">
              Este servidor não reporta progresso — o tempo visto não conta enquanto
              o usares, e se não arrancar troca de servidor aí em cima.
            </p>
          )}

          {showAdblockTip && !loading && !error && !isFullscreen && (
            <div className="watch-adtip" role="note">
              <span>{adblockAdvice()}</span>
              <button onClick={dismissAdblockTip} aria-label="Fechar dica">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>
          )}

          {deadNotice && (
            <div className="watch-notice">
              <span className="watch-notice-text">
                {deadNotice.exhausted
                  ? 'No server responded for this title.'
                  : "This server isn't playing anything."}
              </span>
              <div className="watch-notice-actions">
                {!deadNotice.exhausted && (
                  <button className="watch-notice-btn is-primary" onClick={tryNextServer}>
                    Try another server
                  </button>
                )}
                <button className="watch-notice-btn" onClick={() => setDeadNotice(null)}>
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {showEpisodes && (
            <>
              <div className="ep-scrim" onClick={() => setShowEpisodes(false)} />
              <aside className="ep-panel">
                <div className="ep-panel-head">
                  <span className="ep-panel-title">Episodes</span>
                  <button className="ep-panel-close" onClick={() => setShowEpisodes(false)} aria-label="Close episodes">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                    </svg>
                  </button>
                </div>

                <div className="ep-seasons">
                  {seasons.map(s => (
                    <button
                      key={s.season_number}
                      className={`ep-season-chip${s.season_number === browseSeason ? ' is-active' : ''}`}
                      onClick={() => setBrowseSeason(s.season_number)}
                    >
                      {s.name || `Season ${s.season_number}`}
                    </button>
                  ))}
                </div>

                <div className="ep-list">
                  {episodes.length === 0 && (
                    <div className="ep-list-loading"><div className="loading-spinner" /></div>
                  )}
                  {episodes.map(ep => {
                    const isCurrent = browseSeason === season && ep.episode_number === episode;
                    return (
                      <button
                        key={ep.episode_number}
                        className={`ep-item${isCurrent ? ' is-current' : ''}`}
                        onClick={() => pickEpisode(ep.episode_number)}
                      >
                        <div className="ep-thumb">
                          {ep.still_url
                            ? <img src={ep.still_url} alt="" loading="lazy" />
                            : <span className="ep-thumb-num">{ep.episode_number}</span>}
                          {isCurrent && <span className="ep-thumb-badge">Now playing</span>}
                        </div>
                        <div className="ep-info">
                          <div className="ep-info-top">
                            <span className="ep-num">E{ep.episode_number}</span>
                            {ep.runtime ? <span className="ep-runtime">{ep.runtime}m</span> : null}
                          </div>
                          <span className="ep-name">{ep.name || `Episode ${ep.episode_number}`}</span>
                          {ep.overview ? <span className="ep-overview">{ep.overview}</span> : null}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </aside>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default WatchPlayer;
