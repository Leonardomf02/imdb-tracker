// Tudo o que faz do CineSpot uma app instalável: registo do service worker,
// aviso de versão nova, detecção de "está a correr como app" e o convite a
// instalar. Nada disto corre em desenvolvimento — um service worker a servir
// ficheiros em cache durante o `npm run dev` só dá dores de cabeça.

export const isIOS = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  // o iPad diz-se um Mac desde o iPadOS 13; o que o denuncia é o ecrã táctil
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export const isStandalone = () =>
  window.navigator.standalone === true ||
  window.matchMedia('(display-mode: standalone)').matches ||
  window.matchMedia('(display-mode: fullscreen)').matches ||
  window.matchMedia('(display-mode: minimal-ui)').matches;

// ─── Service worker ─────────────────────────────────────────────

let reloading = false;

export function registerServiceWorker(onUpdateAvailable) {
  if (!('serviceWorker' in navigator)) return;

  if (!import.meta.env.PROD) {
    // um service worker de um build anterior no mesmo endereço servia ficheiros
    // velhos por cima do servidor de desenvolvimento
    navigator.serviceWorker.getRegistrations().then((regs) => regs.forEach((r) => r.unregister()));
    return;
  }
  // fora de HTTPS (ou localhost) o browser recusa o registo — e não é erro nenhum
  if (!window.isSecureContext) return;

  // Só se recarrega quando um service worker substitui outro. Na primeiríssima
  // visita não há nenhum a controlar a página e o clients.claim() também dispara
  // este evento — recarregar aí era a app a piscar sem razão à pessoa.
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });

  const start = async () => {
    try {
      const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });

      // "waiting" com um controlador activo = versão nova à espera de entrar
      const announce = () => {
        if (reg.waiting && navigator.serviceWorker.controller) onUpdateAvailable(reg);
      };
      announce();
      reg.addEventListener('updatefound', () => {
        const installing = reg.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed') announce();
        });
      });

      // no iPhone a app fica em segundo plano em vez de fechar: é ao voltar ao
      // ecrã que faz sentido ir ver se há versão nova
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reg.update().catch(() => {});
      });
    } catch {
      // sem service worker a app funciona na mesma, só não fica disponível offline
    }
  };

  // esperar pelo load para não disputar largura de banda com o primeiro ecrã —
  // mas se a página já carregou (é o caso normal, o React monta depois), já vai
  if (document.readyState === 'complete') start();
  else window.addEventListener('load', start, { once: true });
}

export function applyUpdate(reg) {
  if (reg?.waiting) reg.waiting.postMessage('SKIP_WAITING');
  else window.location.reload();
}

// ─── Convite a instalar ─────────────────────────────────────────
// No Android/desktop o browser avisa que a app é instalável (beforeinstallprompt)
// e deixa abrir o diálogo à ordem. No iOS não existe nada disso: só resta
// explicar o caminho do menu Partilhar.

let deferredPrompt = null;

export function watchInstallPrompt(onAvailable) {
  const onBeforeInstall = (e) => {
    e.preventDefault();
    deferredPrompt = e;
    onAvailable(true);
  };
  const onInstalled = () => {
    deferredPrompt = null;
    onAvailable(false);
  };
  window.addEventListener('beforeinstallprompt', onBeforeInstall);
  window.addEventListener('appinstalled', onInstalled);
  return () => {
    window.removeEventListener('beforeinstallprompt', onBeforeInstall);
    window.removeEventListener('appinstalled', onInstalled);
  };
}

export async function promptInstall() {
  if (!deferredPrompt) return false;
  deferredPrompt.prompt();
  const { outcome } = await deferredPrompt.userChoice;
  deferredPrompt = null;
  return outcome === 'accepted';
}

// ─── Ecrã de arranque para aparelhos que a tabela não conhece ───
// O index.html traz imagens para todos os iPhone/iPad conhecidos. Se amanhã
// sair um com outro ecrã, nenhuma serve e o iOS arranca em branco — este
// desenho é feito no momento, com a medida exacta do aparelho.

function drawSplash(w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#09090b';
  ctx.fillRect(0, 0, w, h);

  const cx = w / 2;
  const cy = h / 2;
  const r = Math.min(w, h) * 0.115;

  ctx.beginPath();
  ctx.arc(cx, cy, r * 1.136, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(168, 85, 247, 0.22)';
  ctx.lineWidth = r * 0.045;
  ctx.stroke();

  const grad = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
  grad.addColorStop(0, '#e9d5ff');
  grad.addColorStop(0.45, '#a855f7');
  grad.addColorStop(1, '#6d28d9');
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = grad;
  ctx.fill();

  const k = r / 132;
  ctx.beginPath();
  ctx.moveTo(cx - 33 * k, cy - 60.5 * k);
  ctx.lineTo(cx + 76 * k, cy);
  ctx.lineTo(cx - 33 * k, cy + 60.5 * k);
  ctx.closePath();
  ctx.fillStyle = '#0b0912';
  ctx.strokeStyle = '#0b0912';
  ctx.lineWidth = 18 * k;
  ctx.lineJoin = 'round';
  ctx.fill();
  ctx.stroke();

  return canvas.toDataURL('image/png');
}

export function ensureSplashScreen() {
  if (!isIOS()) return;

  const links = [...document.querySelectorAll('link[rel="apple-touch-startup-image"]')];
  if (links.some((l) => l.media && window.matchMedia(l.media).matches)) return;

  const dpr = window.devicePixelRatio || 2;
  // o iOS dá sempre a medida em retrato, rode-se o aparelho ou não
  const dw = Math.min(screen.width, screen.height);
  const dh = Math.max(screen.width, screen.height);

  for (const orientation of ['portrait', 'landscape']) {
    const w = Math.round((orientation === 'portrait' ? dw : dh) * dpr);
    const h = Math.round((orientation === 'portrait' ? dh : dw) * dpr);
    const link = document.createElement('link');
    link.rel = 'apple-touch-startup-image';
    link.media = `(device-width: ${dw}px) and (device-height: ${dh}px) and (-webkit-device-pixel-ratio: ${dpr}) and (orientation: ${orientation})`;
    link.href = drawSplash(w, h);
    document.head.appendChild(link);
  }
}
