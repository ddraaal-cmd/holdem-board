export type DeckColorMode = '2color' | '4color';

const UI_PREFS_KEY = 'holdem_ui_prefs';

interface StoredUiPrefs {
  deckColorMode: DeckColorMode;
}

export function loadDeckColorMode(): DeckColorMode {
  try {
    const raw = localStorage.getItem(UI_PREFS_KEY);
    if (!raw) return '2color';
    const parsed = JSON.parse(raw) as Partial<StoredUiPrefs>;
    if (parsed.deckColorMode === '4color' || parsed.deckColorMode === '2color') {
      return parsed.deckColorMode;
    }
    return '2color';
  } catch {
    return '2color';
  }
}

export function saveDeckColorMode(mode: DeckColorMode): void {
  try {
    const payload: StoredUiPrefs = { deckColorMode: mode };
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage quota errors
  }
}
