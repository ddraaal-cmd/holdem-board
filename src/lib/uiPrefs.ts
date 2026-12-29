export type DeckColorMode = '2color' | '4color';

const UI_PREFS_KEY = 'holdem_ui_prefs';

export interface StoredUiPrefs {
  deckColorMode: DeckColorMode;
  timerSoundEnabled: boolean;
}

const DEFAULT_UI_PREFS: StoredUiPrefs = {
  deckColorMode: '2color',
  timerSoundEnabled: true,
};

export function loadUiPrefs(): StoredUiPrefs {
  try {
    const raw = localStorage.getItem(UI_PREFS_KEY);
    if (!raw) return { ...DEFAULT_UI_PREFS };
    const parsed = JSON.parse(raw) as Partial<StoredUiPrefs> | null;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_UI_PREFS };

    return {
      deckColorMode: parsed.deckColorMode === '4color' ? '4color' : '2color',
      timerSoundEnabled:
        typeof parsed.timerSoundEnabled === 'boolean'
          ? parsed.timerSoundEnabled
          : DEFAULT_UI_PREFS.timerSoundEnabled,
    };
  } catch {
    return { ...DEFAULT_UI_PREFS };
  }
}

function saveUiPrefs(next: StoredUiPrefs): void {
  try {
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
}

export function loadDeckColorMode(): DeckColorMode {
  return loadUiPrefs().deckColorMode;
}

export function saveDeckColorMode(mode: DeckColorMode): void {
  const current = loadUiPrefs();
  saveUiPrefs({ ...current, deckColorMode: mode });
}

export function loadTimerSoundEnabled(): boolean {
  return loadUiPrefs().timerSoundEnabled;
}

export function saveTimerSoundEnabled(enabled: boolean): void {
  const current = loadUiPrefs();
  saveUiPrefs({ ...current, timerSoundEnabled: enabled });
}
