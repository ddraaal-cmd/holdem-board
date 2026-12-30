import {
  BADGE_BY_ID,
  type BadgeMetadata,
  formatBadgeMiniLabel,
} from '../constants/badges';
import { BadgeIcon } from './BadgeIcon';

export { BadgeIcon };

interface BadgeMiniPillProps {
  badgeId: string | null | undefined;
  metadata?: BadgeMetadata | null;
  size?: 'xs' | 'sm';
  nowMs?: number;
  className?: string;
}

/**
 * Compact 1-line badge pill for Table Seats, Hero Dock, and Leaderboard rows:
 * - Cumulative (14): `[SVG] 블러핑 장인 · 24`, `[SVG] 공식 억까 · 19`, `[SVG] 테이블 단골 · 142판`
 * - Best record (`win_streak_3`): `[SVG] 연승 가도 · 5연승`
 * - Active Weekly Top 100: `[SVG] 1월 2주 Top 100` (expired -> hidden)
 * - Milestones (2): `[SVG] 아레나 입문자`, `[SVG] 첫 트로피` (no number)
 * Applies each badge's bespoke accent theme subtly over a dark slate base for clear legibility.
 */
export function BadgeMiniPill({
  badgeId,
  metadata,
  size = 'xs',
  nowMs,
  className = '',
}: BadgeMiniPillProps) {
  if (!badgeId) return null;
  const def = BADGE_BY_ID[badgeId];
  if (!def) return null;

  const label = formatBadgeMiniLabel(badgeId, metadata, nowMs);
  if (!label) return null;

  const sizeClass =
    size === 'xs'
      ? 'pl-1 pr-1.5 py-[1px] text-[8.5px] gap-1'
      : 'pl-1.5 pr-2 py-0.5 text-[10px] gap-1';

  return (
    <span
      style={{
        backgroundColor: def.theme.pillBg,
        borderColor: def.theme.pillBorder,
        color: def.theme.pillText,
        boxShadow: `0 0 8px ${def.theme.glowColor}`,
      }}
      className={`inline-flex items-center rounded-full border font-extrabold whitespace-nowrap max-w-full overflow-hidden bg-slate-950/75 ${sizeClass} ${className}`}
    >
      <BadgeIcon badgeId={def.id} size="xs" />
      <span className="truncate">{label}</span>
    </span>
  );
}
