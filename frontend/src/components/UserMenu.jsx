import { useState, useRef, useEffect } from 'react';

function UserMenu({ user, onLogout, onShowList, onShowPreferences }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    const handleClick = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  const initial = (user.display_name || user.username || '?')[0].toUpperCase();

  return (
    <div className="user-menu" ref={ref}>
      <button className="user-avatar" onClick={() => setOpen(!open)} title={user.display_name || user.username}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
          <circle cx="12" cy="7" r="4"/>
        </svg>
      </button>

      {open && (
        <div className="user-dropdown">
          <div className="user-dropdown-header">
            <span className="user-dropdown-name">{user.display_name || user.username}</span>
            <span className="user-dropdown-user">@{user.username}</span>
          </div>
          <div className="user-dropdown-divider" />
          <button className="user-dropdown-item" onClick={() => { onShowPreferences(); setOpen(false); }}>
            Preferences
          </button>
          <div className="user-dropdown-divider" />
          <button className="user-dropdown-item user-dropdown-logout" onClick={() => { onLogout(); setOpen(false); }}>
            Sign Out
          </button>
        </div>
      )}
    </div>
  );
}

export default UserMenu;
