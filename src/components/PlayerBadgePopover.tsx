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
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#020a0d]/80 backdrop-blur-sm p-4 pb-[var(--safe-bottom-netlify)]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="player-badge-popover-title"
    >
      <div
        className="w-full max-w-xs rounded-2xl arena-elevated p-4 shadow-[0_24px_64px_rgba(0,0,0,0.75)] space-y-3.5"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header: TierEmblem + Nickname + Tier Title (NO exact LP!) */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <TierEmblem lp={meta.lp} size="md" />
            <div className="min-w-0">
              <h2
                id="player-badge-popover-title"
                className="text-base font-extrabold text-slate-50 truncate"
              >
                {displayNickname || meta.nickname}
              </h2>
              <div className="text-[11px] font-bold text-[#D4B982] mt-0.5">
                {tier.title} · <span className="text-slate-400 font-medium">{tier.subtitle}</span>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="닫기"
            className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white flex items-center justify-center touch-manipulation shrink-0 transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Official Ranked Record (NO exact LP exposed at table) */}
        <div className="grid grid-cols-3 gap-1.5 text-center">
          <div className="rounded-xl arena-inset py-2 px-1.5">
            <div className="text-[10px] text-slate-400">랭크전</div>
            <div className="text-xs font-mono font-extrabold text-slate-100 mt-0.5">
              {meta.games_played}전
            </div>
          </div>
          <div className="rounded-xl arena-inset py-2 px-1.5">
            <div className="text-[10px] text-slate-400">1위 우승</div>
            <div className="text-xs font-mono font-extrabold text-[#D4B982] mt-0.5">
              {meta.first_place_count}승
            </div>
          </div>
          <div className="rounded-xl arena-inset py-2 px-1.5">
            <div className="text-[10px] text-slate-400">우승률</div>
            <div className="text-xs font-mono font-extrabold text-emerald-300 mt-0.5">
              {winRate}%
            </div>
          </div>
        </div>

        {/* Equipped Official Badge Detail (Restrained Mind Sports Surface + Custom SVG) */}
        {showBadge && badgeDef && rarityMeta ? (
          <div
            className={`rounded-xl border p-3 space-y-2.5 ${
              badgeDef.rarity === 'legendary'
                ? 'bg-[#122a2f]/90 border-[#D4B982]/40'
                : 'bg-[#0b2329]/90 border-emerald-400/30'
            }`}
          >
            <div className="flex items-center gap-2.5">
              <span
                className={`w-11 h-11 rounded-xl border flex items-center justify-center shrink-0 ${
                  badgeDef.rarity === 'legendary'
                    ? 'bg-[#D4B982]/12 border-[#D4B982]/35'
                    : 'bg-emerald-500/12 border-emerald-400/30'
                }`}
              >
                <BadgeIcon badgeId={badgeDef.id} size="sm" className="scale-125" />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span
                    className={`inline-flex items-center px-1.5 py-0.5 rounded-md border text-[9.5px] font-extrabold shrink-0 ${
                      badgeDef.rarity === 'legendary'
                        ? 'bg-[#D4B982]/16 border-[#D4B982]/40 text-[#D4B982]'
                        : 'bg-emerald-500/14 border-emerald-400/35 text-emerald-200'
                    }`}
                  >
                    {rarityMeta.label}
                  </span>
                  <span className="text-sm font-extrabold text-slate-50 truncate">{badgeDef.name}</span>
                </div>
              </div>
            </div>

            {isWeekly ? (
              <div className="rounded-lg arena-inset border-[#D4B982]/35 px-2.5 py-2 flex items-center gap-1.5 text-[11px] font-bold text-[#D4B982] leading-snug">
                <Crown className="w-4 h-4 shrink-0" />
                <span>{recordText}</span>
              </div>
            ) : badgeDef.displayMode === 'milestone' ? (
              <div className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-300">
                <Calendar className="w-3 h-3 text-slate-400 shrink-0" />
                <span>{recordText}</span>
              </div>
            ) : (
              <div className="rounded-lg arena-inset px-2.5 py-1.5 flex items-center gap-1.5 text-[11px] font-bold text-slate-100 leading-snug">
                <Sparkles className="w-3.5 h-3.5 text-emerald-300 shrink-0" />
                <span>{recordText}</span>
              </div>
            )}

            <p className="text-[11px] text-slate-300 leading-relaxed">{badgeDef.description}</p>
          </div>
        ) : (
          <div className="rounded-xl arena-inset p-3 flex items-center gap-2 text-xs text-slate-400">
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
