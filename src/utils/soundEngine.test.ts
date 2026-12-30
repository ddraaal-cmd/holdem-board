import { beforeEach, describe, expect, it } from 'vitest';
import {
  __resetSoundStoreForTest,
  classifyActionSound,
  isSoundEnabled,
  setSoundEnabled,
  SOUND_ENABLED_STORAGE_KEY,
  toggleSoundEnabled,
} from './soundEngine';

function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: mockStorage },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockStorage,
    configurable: true,
    writable: true,
  });
  return mockStorage;
}

describe('Unified Global Sound Store & Action Sound Classification', () => {
  let storage: Storage;

  beforeEach(() => {
    storage = installMemoryLocalStorage();
    __resetSoundStoreForTest();
  });

  it('defaults global sound to true and persists toggle under pocket_arena_sound_enabled', () => {
    expect(isSoundEnabled()).toBe(true);

    expect(toggleSoundEnabled()).toBe(false);
    expect(isSoundEnabled()).toBe(false);
    expect(storage.getItem(SOUND_ENABLED_STORAGE_KEY)).toBe('false');

    setSoundEnabled(true);
    expect(isSoundEnabled()).toBe(true);
    expect(storage.getItem(SOUND_ENABLED_STORAGE_KEY)).toBe('true');
  });

  it('migrates legacy holdem_ui_prefs.timerSoundEnabled=false cleanly on first read', () => {
    storage.setItem(
      'holdem_ui_prefs',
      JSON.stringify({ deckColorMode: '4color', timerSoundEnabled: false }),
    );
    __resetSoundStoreForTest();

    expect(isSoundEnabled()).toBe(false);
    expect(storage.getItem(SOUND_ENABLED_STORAGE_KEY)).toBe('false');
  });

  it('classifies Korean poker action texts cleanly across all action types', () => {
    expect(classifyActionSound('철수 올인! (1,000) · 올인 런아웃 진행 중...')).toBe('allin');
    expect(classifyActionSound('영희 올인 콜 (420)')).toBe('allin');
    expect(classifyActionSound('민수 폴드 · 플랍 진행')).toBe('fold');
    expect(classifyActionSound('민수 시간 초과 자동 폴드')).toBe('fold');
    expect(classifyActionSound('지수 체크 · 턴 진행')).toBe('check');
    expect(classifyActionSound('현우 레이즈 120')).toBe('raise');
    expect(classifyActionSound('현우 벳 60')).toBe('raise');
    expect(classifyActionSound('수진 콜 (40)')).toBe('bet');
    expect(classifyActionSound('핸드 #2 시작 (블라인드 5/10)')).toBeNull();
  });
});
