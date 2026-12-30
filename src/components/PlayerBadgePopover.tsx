import { useEffect } from 'react';
import { Award, Calendar, Crown, Sparkles, Trophy, X } from 'lucide-react';
import {
  BADGE_BY_ID,
  formatBadgePopoverRecord,
  getTierFromLp,
  isWeeklyBadgeActive,
  RARITY_META,
} from '../constants/badges';
import type { RoomPlayerPublicMeta } from '../types/game';
import { BadgeIcon } from './BadgeIcon';
import { TierEmblem } from './TierEmblem';

interface PlayerBadgePopoverProps {
  meta: RoomPlayerPublicMeta | null;
  displayNickname?: string;
  onClose: () => void;
}

/**
 * In-game table player profile & badge detail popover.
 * Intentionally hides exact LP numbers (shows TierEmblem + Tier Name + Ranked Record + Badge Detail ONLY)
 * to preserve table immersion and psychological play.
 */
export function PlayerBadgePopover({ meta, displayNickname, onClose }: PlayerBadgePopoverProps) {
  useEffect(() => {
    if (!meta) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [meta, onClose]);

  if (!meta) return null;

  const tier = getTierFromLp(meta.lp);
  const badgeDef = meta.equipped_badge_id ? BADGE_BY_ID[meta.equipped_badge_id] : null;
  const isWeekly = badgeDef?.displayMode === 'weekly';
  const weeklyActive = isWeekly && isWeeklyBadgeActive(meta.equipped_badge_metadata);
  const showBadge = Boolean(badgeDef && (!isWeekly || weeklyActive));
  const rarityMeta = badgeDef ? RARITY_META[badgeDef.rarity] : null;

  const winRate =
    meta.games_played > 0 ? Math.round((meta.first_place_count / meta.games_played) * 100) : 0;

  const recordText =
    showBadge && badgeDef
      ? formatBadgePopoverRecord(
          badgeDef.id,
          meta.equipped_badge_metadata,
          meta.equipped_badge_unlocked_at,
        )
      : '';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4 pb-[calc(4rem+env(safe-area-inset-bottom))]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="player-badge-popover-title"
    >
      <div
        className="w-full max-w-xs rounded-3xl bg-slate-900/95 border border-emerald-700/60 p-4 shadow-2xl shadow-black/80 space-y-3.5"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header: TierEmblem + Nickname + Tier Title (NO exact LP!) */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <TierEmblem lp={meta.lp} size="md" />
            <div className="min-w-0">
              <h2
                id="player-badge-popover-title"
                className="text-base font-black text-slate-50 truncate"
              >
                {displayNickname || meta.nickname}
              </h2>
              <div className="text-[11px] font-bold text-amber-300 mt-0.5">
                {tier.title} · <span className="text-slate-400 font-medium">{tier.subtitle}</span>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="닫기"
            className="p-1.5 rounded-xl bg-slate-800/80 text-slate-400 hover:text-slate-200 touch-manipulation shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Official Ranked Record (NO exact LP exposed at table) */}
        <div className="grid grid-cols-3 gap-1.5 text-center">
          <div className="rounded-xl bg-slate-950/80 border border-slate-800 py-2 px-1.5">
            <div className="text-[10px] text-slate-400">공식 랭크</div>
            <div className="text-xs font-mono font-extrabold text-slate-100 mt-0.5">
              {meta.games_played}전
            </div>
          </div>
          <div className="rounded-xl bg-slate-950/80 border border-slate-800 py-2 px-1.5">
            <div className="text-[10px] text-slate-400">1위 우승</div>
            <div className="text-xs font-mono font-extrabold text-amber-300 mt-0.5">
              {meta.first_place_count}승
            </div>
          </div>
          <div className="rounded-xl bg-slate-950/80 border border-slate-800 py-2 px-1.5">
            <div className="text-[10px] text-slate-400">우승률</div>
            <div className="text-xs font-mono font-extrabold text-emerald-300 mt-0.5">
              {winRate}%
            </div>
          </div>
        </div>

        {/* Equipped Official Badge Detail (Bespoke Badge Theme + Custom SVG) */}
        {showBadge && badgeDef && rarityMeta ? (
          <div
            style={{
              background: badgeDef.theme.cardBg,
              borderColor: badgeDef.theme.pillBorder,
              boxShadow: `0 6px 20px -6px ${badgeDef.theme.glowColor}`,
            }}
            className="rounded-2xl border p-3 space-y-2.5"
          >
            <div className="flex items-center gap-2.5">
              <span
                style={{
                  backgroundColor: badgeDef.theme.pillBg,
                  borderColor: badgeDef.theme.pillBorder,
                  boxShadow: `0 0 10px ${badgeDef.theme.glowColor}`,
                }}
                className="w-11 h-11 rounded-2xl border flex items-center justify-center shrink-0"
              >
                <BadgeIcon badgeId={badgeDef.id} size="sm" className="scale-125" />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span
                    className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[9.5px] font-extrabold shrink-0 ${rarityMeta.pillClass}`}
                  >
                    {rarityMeta.label}
                  </span>
                  <span className="text-sm font-black text-slate-50 truncate">{badgeDef.name}</span>
                </div>
              </div>
            </div>

            {/* Record Highlight Box: Weekly / Cumulative / Best Record / Milestone */}
            {isWeekly ? (
              <div className="rounded-xl bg-slate-950/75 border border-amber-400/50 px-2.5 py-2 flex items-center gap-1.5 text-[11px] font-extrabold text-amber-200 leading-snug">
                <Crown className="w-4 h-4 text-amber-300 shrink-0" />
                <span>{recordText}</span>
              </div>
            ) : badgeDef.displayMode === 'milestone' ? (
              <div className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-300">
                <Calendar className="w-3 h-3 text-slate-400 shrink-0" />
                <span>{recordText}</span>
              </div>
            ) : (
              <div className="rounded-xl bg-slate-950/65 border border-white/10 px-2.5 py-1.5 flex items-center gap-1.5 text-[11px] font-extrabold text-slate-100 leading-snug">
                <Sparkles className={`w-3.5 h-3.5 shrink-0 ${rarityMeta.accentTextClass}`} />
                <span>{recordText}</span>
              </div>
            )}

            <p className="text-[11px] text-slate-300 leading-relaxed">{badgeDef.description}</p>
          </div>
        ) : (
          <div className="rounded-2xl bg-slate-950/70 border border-slate-800 p-3 flex items-center gap-2 text-xs text-slate-400">
            <Award className="w-4 h-4 text-slate-500 shrink-0" />
            <span>현재 장착 중인 공식 훈장이 없습니다.</span>
          </div>
        )}

        <div className="text-[10px] text-center text-slate-500 flex items-center justify-center gap-1">
          <Trophy className="w-3 h-3 text-slate-600" />
          <span>정확한 LP는 내 프로필과 공식 Top 100 랭킹에서 확인하세요</span>
        </div>
      </div>
    </div>
  );
}
