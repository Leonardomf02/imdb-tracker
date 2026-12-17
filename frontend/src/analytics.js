// Recolha de utilização para a secção de administração.
//
// Porquê no cliente: sendo isto uma SPA, mudar de secção, abrir um título ou
// pesquisar não gera pedido nenhum que o servidor consiga ver. Os eventos são
// acumulados e enviados em lote, para não haver um pedido por clique.
//
// O caminho chama-se `/api/pulse` de propósito: qualquer coisa com "analytics"
// ou "track" no URL é apanhada pelas listas dos adblockers e por DNS filtrado.

const API_BASE = (import.meta.env.VITE_API_URL ?? 'http://localhost:8000') + '/api';

const VISITOR_KEY = 'cs_vid';
const SESSION_KEY = 'cs_sid';

const FLUSH_AFTER_MS = 4000;   // tempo de espera a juntar eventos antes de enviar
const FLUSH_AT_COUNT = 10;     // ou logo que haja este número na fila
const DEDUP_WINDOW_MS = 1000;  // ignora o mesmo evento repetido (React em dev repete)

function randomId() {
  if (crypto?.randomUUID) return crypto.randomUUID();
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

// Id aleatório, não impressão digital: identifica o browser para se poder contar
// "quantas pessoas", e desaparece se a pessoa limpar os dados do site.
function stored(store, key) {
  try {
    let value = store.getItem(key);
    if (!value) {
      value = randomId();
      store.setItem(key, value);
    }
    return value;
  } catch {
    return 'anon';   // modo privado com storage bloqueado
  }
}

const visitorId = stored(localStorage, VISITOR_KEY);   // persiste entre visitas
const sessionId = stored(sessionStorage, SESSION_KEY); // uma por separador

let queue = [];
let timer = null;
let last = { key: '', at: 0 };

function send(events, keepalive = false) {
  if (!events.length) return;
  const token = localStorage.getItem('token') || sessionStorage.getItem('token');
  fetch(`${API_BASE}/pulse`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ events }),
    // keepalive deixa o pedido acabar depois de a página fechar. Não se usa
    // sendBeacon porque esse não deixa pôr o cabeçalho de autenticação, e sem
    // ele o evento perdia a associação à conta.
    keepalive,
  }).catch(() => {});
}

function flush(keepalive = false) {
  if (timer) { clearTimeout(timer); timer = null; }
  const batch = queue;
  queue = [];
  send(batch, keepalive);
}

export function track(event, props = {}) {
  const key = `${event}|${props.section || ''}|${props.content_type || ''}|${props.imdb_id || ''}`;
  const now = Date.now();
  if (key === last.key && now - last.at < DEDUP_WINDOW_MS) return;
  last = { key, at: now };

  queue.push({ event, visitor_id: visitorId, session_id: sessionId, ...props });

  if (queue.length >= FLUSH_AT_COUNT) flush();
  else if (!timer) timer = setTimeout(() => flush(), FLUSH_AFTER_MS);
}

let started = false;

export function startTracking() {
  if (started) return;
  started = true;
  track('visit', { meta: { ref: document.referrer || null, w: window.innerWidth } });

  // Ao esconder o separador é a última garantia de que a fila sai — o `pagehide`
  // sozinho não dispara em todos os casos no iOS.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush(true);
  });
  window.addEventListener('pagehide', () => flush(true));
}
