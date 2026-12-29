export const APP_NAME = '포켓 아레나';
export const APP_NAME_EN = 'Pocket Arena';
export const APP_TITLE = `${APP_NAME} | 6-Max 홀덤 랭크`;
export const APP_SUBTITLE = '6-Max 홀덤 공식 랭크 · 친선 연습 · 오프라인 칩 보드';

export const MODE_LABELS = {
  ranked: '공식 랭크',
  friendly: '친선 · LP 미반영',
  offline: '오프라인 보드',
} as const;

export type RoomBadgeKind = keyof typeof MODE_LABELS;

export function getRoomBadgeKind(gameMode: 'offline' | 'online', isRanked: boolean): RoomBadgeKind {
  if (gameMode === 'offline') return 'offline';
  return isRanked ? 'ranked' : 'friendly';
}
