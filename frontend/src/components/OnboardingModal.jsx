import { useState } from 'react';
import { updatePreferences, skipOnboarding } from '../api';

const ALL_GENRES = [
  'Action', 'Adventure', 'Animation', 'Comedy', 'Crime', 'Documentary',
  'Drama', 'Family', 'Fantasy', 'History', 'Horror', 'Music',
  'Mystery', 'Romance', 'Sci-Fi', 'Thriller', 'War', 'Western',
];

const DECADES = [
  { label: 'Before 1980', start: 1900, end: 1979 },
  { label: '1980s', start: 1980, end: 1989 },
  { label: '1990s', start: 1990, end: 1999 },
  { label: '2000s', start: 2000, end: 2009 },
  { label: '2010s', start: 2010, end: 2019 },
  { label: '2020s', start: 2020, end: 2029 },
];

function OnboardingModal({ onComplete, onSkip }) {
  const [selectedGenres, setSelectedGenres] = useState([]);
  const [selectedDecades, setSelectedDecades] = useState([]);
  const [saving, setSaving] = useState(false);

  const toggleGenre = (genre) => {
    setSelectedGenres(prev =>
      prev.includes(genre) ? prev.filter(g => g !== genre) : [...prev, genre]
    );
  };

  const toggleDecade = (label) => {
    setSelectedDecades(prev =>
      prev.includes(label) ? prev.filter(d => d !== label) : [...prev, label]
    );
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await updatePreferences(selectedGenres, selectedDecades);
      onComplete({
        genres: selectedGenres,
        decades: selectedDecades,
        onboarding_done: 1,
      });
    } catch {
      // silent fail
    } finally {
      setSaving(false);
    }
  };

  const handleSkip = async () => {
    try {
      await skipOnboarding();
    } catch {}
    onSkip();
  };

  return (
    <div className="modal-overlay">
      <div className="modal onboarding-modal">
        <div className="onboarding-header">
          <h2>Welcome! Set up your taste</h2>
          <p className="onboarding-sub">Pick your favorite genres and era — this helps us recommend better movies for you.</p>
        </div>

        <div className="onboarding-section">
          <label className="onboarding-label">Genres you enjoy</label>
          <div className="onboarding-chips">
            {ALL_GENRES.map(g => (
              <button
                key={g}
                className={`chip ${selectedGenres.includes(g) ? 'active' : ''}`}
                onClick={() => toggleGenre(g)}
              >
                {g}
              </button>
            ))}
          </div>
        </div>

        <div className="onboarding-section">
          <label className="onboarding-label">Preferred eras</label>
          <div className="onboarding-chips">
            {DECADES.map(d => (
              <button
                key={d.label}
                className={`chip ${selectedDecades.includes(d.label) ? 'active' : ''}`}
                onClick={() => toggleDecade(d.label)}
              >
                {d.label}
              </button>
            ))}
          </div>
        </div>

        <div className="onboarding-actions">
          <button className="auth-submit" onClick={handleSave} disabled={saving || selectedGenres.length === 0}>
            {saving ? 'Saving...' : 'Save Preferences'}
          </button>
          <button className="onboarding-skip" onClick={handleSkip}>
            Skip for now
          </button>
        </div>
      </div>
    </div>
  );
}

export { ALL_GENRES, DECADES };
export default OnboardingModal;
