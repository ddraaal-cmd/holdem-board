import {
  Award,
  Crown,
  Diamond,
  Eye,
  Flame,
  Ghost,
  HeartCrack,
  Layers,
  Shield,
  ShieldCheck,
  Skull,
  Snowflake,
  Sparkles,
  Swords,
  Target,
  Trophy,
  Waves,
  Zap,
} from 'lucide-react';
import {
  BADGE_BY_ID,
  type BadgeMetadata,
  formatBadgeMiniLabel,
  RARITY_META,
} from '../constants/badges';

export function BadgeIcon({ iconKey, className = 'w-3 h-3' }: { iconKey: string; className?: string }) {
  switch (iconKey) {
    case 'crown':
      return <Crown className={className} />;
    case 'sparkles':
      return <Sparkles className={className} />;
    case 'eye':
      return <Eye className={className} />;
    case 'shield-check':
      return <ShieldCheck className={className} />;
    case 'flame':
      return <Flame className={className} />;
    case 'zap':
      return <Zap className={className} />;
    case 'skull':
      return <Skull className={className} />;
    case 'waves':
      return <Waves className={className} />;
    case 'diamond':
      return <Diamond className={className} />;
    case 'ghost':
      return <Ghost className={className} />;
    case 'heart-crack':
      return <HeartCrack className={className} />;
    case 'snowflake':
      return <Snowflake className={className} />;
    case 'swords':
      return <Swords className={className} />;
    case 'target':
      return <Target className={className} />;
    case 'shield':
      return <Shield className={className} />;
    case 'trophy':
      return <Trophy className={className} />;
    case 'award':
      return <Award className={className} />;
    case 'layers':
      return <Layers className={className} />;
    default:
      return <Award className={className} />;
  }
}

interface BadgeMiniPillProps {
  badgeId: string | null | undefined;
  metadata?: BadgeMetadata | null;
  size?: 'xs' | 'sm';
  nowMs?: number;
  className?: string;
}

/**
 * Compact 1-line badge pill for Table Seats, Hero Dock, and Leaderboard rows:
 * - Cumulative (14): `[Icon] 블러핑 장인 · 24`, `[Icon] 공식 억까 · 19`, `[Icon] 테이블 단골 · 142판`
 * - Best record (`win_streak_3`): `[Icon] 연승 가도 · 5연승`
 * - Active Weekly Top 100: `[Crown] 1월 2주 Top 100` (expired -> hidden)
 * - Milestones (2): `[Icon] 아레나 입문자`, `[Icon] 첫 트로피` (no number)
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

  const rarityStyle = RARITY_META[def.rarity];
  const sizeClass =
    size === 'xs'
      ? 'px-1.5 py-[1px] text-[8.5px] gap-0.5'
      : 'px-2 py-0.5 text-[10px] gap-1';
  const iconClass = size === 'xs' ? 'w-2.5 h-2.5 shrink-0' : 'w-3 h-3 shrink-0';

  return (
    <span
      className={`inline-flex items-center rounded-full border font-extrabold whitespace-nowrap max-w-full overflow-hidden ${rarityStyle.pillClass} ${sizeClass} ${className}`}
    >
      <BadgeIcon iconKey={def.iconKey} className={iconClass} />
      <span className="truncate">{label}</span>
    </span>
  );
}
