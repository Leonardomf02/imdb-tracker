import { useEffect, useRef, useState } from 'react';
import {
  registerServiceWorker, applyUpdate, watchInstallPrompt, promptInstall,
  ensureSplashScreen, isIOS, isStandalone,
} from '../pwa';

// O que só existe quando o CineSpot corre como app: convite a instalar, aviso
// de versão nova e puxar-para-recarregar. Montado uma vez pela App — trata
// também do registo do service worker, para não haver dois sítios a fazê-lo.

const DISMISSED_KEY = 'pwaInstallDismissed';
const DISMISS_DAYS = 30;
const PULL_THRESHOLD = 80;

function dismissedRecently() {
  const at = Number(localStorage.getItem(DISMISSED_KEY) || 0);
  return at > 0 && Date.now() - at < DISMISS_DAYS * 24 * 3600 * 1000;
}

const ShareIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
       strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 16V4" /><path d="m8 8 4-4 4 4" />
    <path d="M5 13v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5" />
  </svg>
);

const PlusSquare = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
       strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="4" y="4" width="16" height="16" rx="4" /><path d="M12 8v8M8 12h8" />
  </svg>
);

// Instalada, a app não tem barra de endereço — logo, não tem como recarregar.
// Este é o gesto que toda a gente espera: puxar para baixo no topo da lista.
// Só entra quando a app está mesmo instalada, e nunca com um modal aberto (os
// modais põem o body em overflow:hidden).
function usePullToRefresh(enabled) {
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const state = useRef({ startX: 0, startY: 0, active: false, distance: 0 });

  useEffect(() => {
    if (!enabled) return undefined;

    const s = state.current;

    const onStart = (e) => {
      if (e.touches.length !== 1 || window.scrollY > 0) return;
      if (document.body.style.overflow === 'hidden') return;
      s.startX = e.touches[0].clientX;
      s.startY = e.touches[0].clientY;
      s.active = true;
      s.distance = 0;
    };

    const onMove = (e) => {
      if (!s.active) return;
      const dy = e.touches[0].clientY - s.startY;
      const dx = Math.abs(e.touches[0].clientX - s.startX);
      // as tiras de menus deslizam na horizontal: aí o gesto não é para recarregar
      if (dy <= 0 || dx > dy || window.scrollY > 0) {
        s.active = false;
        s.distance = 0;
        setPull(0);
        return;
      }
      s.distance = Math.min(dy * 0.5, 120); // resistência, como no iOS
      setPull(s.distance);
    };

    const onEnd = () => {
      if (!s.active) return;
      s.active = false;
      if (s.distance >= PULL_THRESHOLD) {
        setRefreshing(true);
        setTimeout(() => window.location.reload(), 120);
      } else {
        setPull(0);
      }
      s.distance = 0;
    };

    window.addEventListener('touchstart', onStart, { passive: true });
    window.addEventListener('touchmove', onMove, { passive: true });
    window.addEventListener('touchend', onEnd, { passive: true });
    window.addEventListener('touchcancel', onEnd, { passive: true });
    return () => {
      window.removeEventListener('touchstart', onStart);
      window.removeEventListener('touchmove', onMove);
      window.removeEventListener('touchend', onEnd);
      window.removeEventListener('touchcancel', onEnd);
    };
  }, [enabled]);

  return { pull, refreshing };
}

export default function Pwa() {
  const [updateReg, setUpdateReg] = useState(null);
  const [canInstall, setCanInstall] = useState(false);
  const [showIOSTip, setShowIOSTip] = useState(false);
  const [installed] = useState(isStandalone);
  const { pull, refreshing } = usePullToRefresh(installed);

  useEffect(() => {
    registerServiceWorker(setUpdateReg);
    ensureSplashScreen();
    const stop = watchInstallPrompt(setCanInstall);

    let timer;
    if (isIOS() && !installed && !dismissedRecently()) {
      timer = setTimeout(() => setShowIOSTip(true), 2500);
    }
    return () => { stop(); clearTimeout(timer); };
  }, [installed]);

  const dismiss = () => {
    localStorage.setItem(DISMISSED_KEY, String(Date.now()));
    setShowIOSTip(false);
    setCanInstall(false);
  };

  const install = async () => {
    const accepted = await promptInstall();
    if (!accepted) dismiss();
  };

  const armed = pull >= PULL_THRESHOLD;
  const showInstallBar = !installed && (canInstall || showIOSTip);

  return (
    <>
      {(pull > 0 || refreshing) && (
        <div
          className={`pwa-pull${refreshing ? ' is-refreshing' : ''}`}
          style={{ transform: `translate(-50%, ${refreshing ? 56 : pull}px)`, opacity: refreshing ? 1 : Math.min(pull / PULL_THRESHOLD, 1) }}
          aria-hidden="true"
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
               strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
               style={{ transform: refreshing ? 'none' : `rotate(${pull * 3}deg)` }}>
            <polyline points="21 4 21 10 15 10" /><path d="M20 14a8 8 0 1 1-2.3-6.3L21 10" />
          </svg>
          {armed && !refreshing && <span className="pwa-pull-hint">Release</span>}
        </div>
      )}

      {(updateReg || showInstallBar) && (
        <div className="pwa-stack">
          {updateReg && (
            <div className="pwa-toast" role="status">
              <span>New version available</span>
              <button className="pwa-toast-btn" onClick={() => applyUpdate(updateReg)}>Update</button>
              <button className="pwa-x" onClick={() => setUpdateReg(null)} aria-label="Dismiss">✕</button>
            </div>
          )}

          {showInstallBar && (
            <div className="pwa-install" role="dialog" aria-label="Install CineSpot">
              <img className="pwa-install-icon" src="/icons/icon-192.png" alt="" width="40" height="40" />
              <div className="pwa-install-text">
                <strong>Install CineSpot</strong>
                {showIOSTip ? (
                  <span>Tap <ShareIcon /> then <em>Add to Home Screen</em> <PlusSquare /></span>
                ) : (
                  <span>Full screen, on your home screen.</span>
                )}
              </div>
              {canInstall && !showIOSTip && (
                <button className="pwa-install-btn" onClick={install}>Install</button>
              )}
              <button className="pwa-x" onClick={dismiss} aria-label="Dismiss">✕</button>
            </div>
          )}
        </div>
      )}
    </>
  );
}
