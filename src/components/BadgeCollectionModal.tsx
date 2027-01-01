import { useEffect, useState } from 'react';
import {
  Award,
  Calendar,
  Check,
  Crown,
  Eye,
  HelpCircle,
  Link2,
  Lock,
  LogOut,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import {
  type BadgeRarity,
  formatBadgeCollectionCount,
  formatRankedStandingLabel,
  formatUnlockedDate,
  getTierFromLp,
  isWeeklyBadgeActive,
  OFFICIAL_BADGES,
  RARITY_META,
} from '../constants/badges';
import type {
  AuthAccountState,
  MyRankedStanding,
  PlayerProfile,
  UserBadge,
  UserBadgeProgress,
} from '../types/game';
import { formatProviderLabel } from '../utils/authHelper';
import { BadgeIcon } from './BadgeIcon';
import { TierEmblem } from './TierEmblem';
import { TierGuideModal, TierProgressBar } from './TierGuideModal';

interface BadgeCollectionModalProps {
  isOpen: boolean;
  authState?: AuthAccountState;
  myProfile: PlayerProfile | null;
  myBadges: UserBadge[];
  myBadgeProgress: UserBadgeProgress[];
  myRankedStanding?: MyRankedStanding | null;
  serverClockOffsetMs: number;
  onEquipBadge: (badgeId: string | null) => Promise<{ ok: boolean; error?: string }>;
  onOpenAccountLink?: () => void;
  onSignOut?: () => Promise<void>;
  onClose: () => void;
}

type RarityFilter = 'all' | BadgeRarity;

export function BadgeCollectionModal({
  isOpen,
  authState,
  myProfile,
  myBadges,
  myBadgeProgress,
  myRankedStanding = null,
  serverClockOffsetMs,
  onEquipBadge,
  onOpenAccountLink,
  onSignOut,
  onClose,
}: BadgeCollectionModalProps) {
  const [filter, setFilter] = useState<RarityFilter>('all');
  const [busyBadgeId, setBusyBadgeId] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [isTierGuideOpen, setIsTierGuideOpen] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setFeedbackError(null);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || isTierGuideOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, isTierGuideOpen, onClose]);

  if (!isOpen) return null;

  const nowMs = Date.now() + serverClockOffsetMs;
  const badgeMap = new Map<string, UserBadge>(myBadges.map((b) => [b.badge_id, b]));
  const progressMap = new Map<string, number>(
    myBadgeProgress.map((p) => [p.badge_id, p.current_value]),
  );

  const myLp = myProfile?.lp ?? 1000;
  const tier = getTierFromLp(myLp);
  const tickets = myProfile?.god_eye_tickets ?? 0;
  const equippedId = myProfile?.equipped_badge_id ?? null;
  const standingDisplay = formatRankedStandingLabel(myRankedStanding);

  const unlockedCount = OFFICIAL_BADGES.filter((def) => {
    const owned = badgeMap.get(def.id);
    if (!owned) return false;
    if (def.id === 'weekly_top_100') return isWeeklyBadgeActive(owned.metadata, nowMs);
    return true;
  }).length;

  const filteredBadges =
    filter === 'all' ? OFFICIAL_BADGES : OFFICIAL_BADGES.filter((b) => b.rarity === filter);

  const handleToggleEquip = async (badgeId: string) => {
    if (!myProfile) {
      setFeedbackError('닉네임을 설정하고 공식 랭크전을 플레이하면 훈장을 장착할 수 있습니다.');
      return;
    }
    setFeedbackError(null);
    setBusyBadgeId(badgeId);
    try {
      const nextTarget = equippedId === badgeId ? null : badgeId;
      const res = await onEquipBadge(nextTarget);
      if (!res.ok && res.error) {
        setFeedbackError(res.error);
      }
    } finally {
      setBusyBadgeId(null);
    }
  };

  const getProgressValue = (badgeId: string): number => {
    if (badgeId === 'win_streak_3') {
      return Math.max(progressMap.get(badgeId) ?? 0, myProfile?.current_win_streak ?? 0);
    }
    if (badgeId === 'games_20') {
      return Math.max(progressMap.get(badgeId) ?? 0, myProfile?.games_played ?? 0);
    }
    if (badgeId === 'first_ranked') {
      return Math.min(1, Math.max(progressMap.get(badgeId) ?? 0, myProfile?.games_played ?? 0));
    }
    if (badgeId === 'first_win') {
      return Math.min(
        1,
        Math.max(progressMap.get(badgeId) ?? 0, myProfile?.first_place_count ?? 0),
      );
    }
    return progressMap.get(badgeId) ?? 0;
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/80 backdrop-blur-sm sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="badge-collection-modal-title"
    >
      <div
        className="w-full max-w-md md:max-w-2xl h-[92dvh] sm:h-auto sm:max-h-[86dvh] rounded-t-3xl sm:rounded-3xl bg-[#091521] border-t sm:border border-purple-400/45 shadow-2xl shadow-black/90 flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Fixed Header: My Exact LP + TierEmblem + AI God-Eye Tickets */}
        <div className="shrink-0 px-4 pt-4 pb-3 border-b border-slate-800/90 bg-gradient-to-b from-slate-900 to-[#091521] space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <button
                type="button"
                onClick={() => setIsTierGuideOpen(true)}
                title="트럼프 티어 LP 기준표 보기"
                className="relative group focus:outline-none active:scale-95 touch-manipulation shrink-0"
              >
                <TierEmblem lp={myLp} size="md" />
                <span className="absolute -bottom-1 -right-1 w-4 h-4 rounded-full bg-slate-900 border border-amber-400/70 text-amber-300 flex items-center justify-center shadow">
                  <HelpCircle className="w-2.5 h-2.5" />
                </span>
              </button>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <h2
                    id="badge-collection-modal-title"
                    className="text-base font-black text-slate-50 truncate"
                  >
                    공식 훈장 도감
                  </h2>
                  <span className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded-md bg-slate-800 text-amber-300 shrink-0">
                    {unlockedCount} / 18
                  </span>
                </div>
                <div className="text-[11px] text-slate-300 mt-0.5 flex items-center gap-1.5 flex-wrap">
                  <span className="font-bold text-amber-300 font-mono">
                    {myLp.toLocaleString()} LP
                  </span>
                  <span className="text-slate-500">·</span>
                  <span>{tier.title}</span>
                  <button
                    type="button"
                    onClick={() => setIsTierGuideOpen(true)}
                    className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-md bg-slate-800/90 hover:bg-slate-700 border border-slate-700 text-[9.5px] font-bold text-amber-200 active:scale-95 touch-manipulation transition"
                  >
                    <HelpCircle className="w-2.5 h-2.5 text-amber-300" />
                    <span>티어표</span>
                  </button>
                </div>
                <div className="mt-1">
                  {standingDisplay.isRanked ? (
                    <span className="inline-flex items-center px-2 py-0.5 rounded-lg bg-emerald-500/15 border border-emerald-400/45 text-[10px] font-extrabold text-emerald-200">
                      {standingDisplay.text}
                    </span>
                  ) : (
                    <span className="text-[10px] text-slate-400">{standingDisplay.text}</span>
                  )}
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="닫기"
              className="p-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-400 hover:text-slate-200 touch-manipulation shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Next-Tier LP Promotion Gauge */}
          <TierProgressBar lp={myLp} />

          {/* Account Link Status Strip: Guest Link CTA vs Permanent Member Badge + Safe Logout */}
          {authState && (
            authState.isGuest ? (
              onOpenAccountLink && (
                <button
                  type="button"
                  onClick={onOpenAccountLink}
                  className="w-full min-h-[34px] px-3 py-1.5 rounded-xl bg-amber-400/12 hover:bg-amber-400/20 border border-amber-400/45 text-[11px] font-extrabold text-amber-200 flex items-center justify-center gap-1.5 active:scale-[0.99] touch-manipulation transition"
                >
                  <Link2 className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                  <span>임시 게스트 · 연동하고 #태그 없애기</span>
                </button>
              )
            ) : (
              <div className="flex items-center justify-between gap-2 rounded-xl bg-emerald-950/45 border border-emerald-500/35 px-3 py-1.5">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-extrabold text-emerald-200">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-300 shrink-0" />
                  <span>고정 멤버 · {formatProviderLabel(authState.linkedProvider)}</span>
                </span>
                {onSignOut && (
                  <button
                    type="button"
                    onClick={() => {
                      if (window.confirm('로그아웃하시겠습니까?')) {
                        void onSignOut();
                      }
                    }}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-900/90 hover:bg-slate-800 border border-slate-700 text-[10px] font-bold text-slate-300 touch-manipulation transition"
                  >
                    <LogOut className="w-3 h-3" />
                    <span>로그아웃</span>
                  </button>
                )}
              </div>
            )
          )}

          {/* Phase 4 Ready: AI God-Eye Accumulated Ticket Bar */}
          <div className="rounded-2xl bg-gradient-to-r from-indigo-950/75 via-slate-900 to-amber-950/50 border border-indigo-400/45 px-3 py-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-7 h-7 rounded-xl bg-indigo-500/20 border border-indigo-400/50 flex items-center justify-center shrink-0">
                <Eye className="w-3.5 h-3.5 text-indigo-300" />
              </span>
              <div className="min-w-0">
                <div className="text-xs font-extrabold text-indigo-100 truncate">
                  AI 신의 시선 보유 티켓:{' '}
                  <span className="text-amber-300 font-mono">{tickets}장</span>
                </div>
                <div className="text-[10px] text-slate-400 truncate">
                  공식 랭크 일일 첫 1위 시 +1장 지급 (최대 10장 보관)
                </div>
              </div>
            </div>
            <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded-lg bg-slate-950/80 border border-indigo-500/35 text-indigo-200 shrink-0">
              {tickets}/10
            </span>
          </div>

          {/* Rarity Filter Tabs (Total 18: 2 Legendary / 7 Epic / 5 Rare / 4 Common) */}
          <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
            {(
              [
                { key: 'all', label: '전체 (18)' },
                { key: 'legendary', label: '전설 (2)' },
                { key: 'epic', label: '영웅 (7)' },
                { key: 'rare', label: '희귀 (5)' },
                { key: 'common', label: '일반 (4)' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.key}
                type="button"
                onClick={() => setFilter(tab.key)}
                className={`px-2.5 py-1.5 rounded-xl text-[11px] font-bold whitespace-nowrap border touch-manipulation transition ${
                  filter === tab.key
                    ? 'bg-amber-400/20 border-amber-400/60 text-amber-200'
                    : 'bg-slate-900/90 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {feedbackError && (
            <div className="rounded-xl bg-rose-950/75 border border-rose-500/45 px-3 py-2 text-xs text-rose-200">
              {feedbackError}
            </div>
          )}
        </div>

        {/* Scrollable 18-Badge Grid: Mobile 2-col / PC 3-col (Safe-Zone pb-16 preserved) */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 pt-3 pb-[calc(4rem+env(safe-area-inset-bottom))] sm:pb-5 space-y-3">
          <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
            {filteredBadges.map((def) => {
              const owned = badgeMap.get(def.id);
              const rarity = RARITY_META[def.rarity];
              const isWeekly = def.id === 'weekly_top_100';
              const weeklyActive =
                isWeekly && owned ? isWeeklyBadgeActive(owned.metadata, nowMs) : false;
              const hasWeeklyHistory = Boolean(
                isWeekly && owned && (owned.metadata?.best_rank || owned.metadata?.total_weeks),
              );
              const isEquippable = isWeekly ? weeklyActive : Boolean(owned);
              const isEquipped = isEquippable && equippedId === def.id;

              const currentVal = getProgressValue(def.id);
              const clampedVal = Math.min(def.target, currentVal);
              const progressPct = Math.min(
                100,
                Math.round((clampedVal / Math.max(1, def.target)) * 100),
              );

              const fallbackCount =
                def.id === 'win_streak_3'
                  ? myProfile?.best_win_streak
                  : def.id === 'games_20'
                    ? myProfile?.games_played
                    : progressMap.get(def.id);

              const unlockedCountChip = owned
                ? formatBadgeCollectionCount(def.id, owned.metadata, fallbackCount)
                : '';

              return (
                <div
                  key={def.id}
                  className={`rounded-2xl border p-2.5 flex flex-col justify-between gap-2 transition ${
                    isWeekly ? 'col-span-2 md:col-span-3' : ''
                  } ${
                    isEquippable
                      ? ''
                      : 'bg-slate-950/85 border-slate-800/90'
                  }`}
                  style={
                    isEquippable
                      ? {
                          background: def.theme.cardBg,
                          borderColor: def.theme.pillBorder,
                          boxShadow: `0 8px 22px -10px ${def.theme.glowColor}`,
                        }
                      : undefined
                  }
                >
                  {/* Top: Custom 56px SVG Medallion (monochrome silhouette when locked) + Rarity + Name + Description */}
                  {isWeekly ? (
                    <div className="flex items-center gap-3">
                      <div
                        className={`relative w-16 h-16 rounded-2xl border flex items-center justify-center shrink-0 ${
                          isEquippable ? '' : 'bg-slate-900/90 border-slate-800'
                        }`}
                        style={
                          isEquippable
                            ? {
                                backgroundColor: def.theme.pillBg,
                                borderColor: def.theme.pillBorder,
                                boxShadow: `0 0 18px -4px ${def.theme.glowColor}`,
                              }
                            : undefined
                        }
                      >
                        <BadgeIcon badgeId={def.id} size="lg" locked={!isEquippable} />
                        {!isEquippable && (
                          <span
                            aria-hidden="true"
                            className="absolute -bottom-1 -right-1 w-4 h-4 rounded-full bg-slate-900 border border-slate-700 text-slate-400 flex items-center justify-center"
                          >
                            <Lock className="w-2.5 h-2.5" />
                          </span>
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span
                            className={`text-[9px] font-extrabold px-1.5 py-0.5 rounded-full border shrink-0 ${
                              isEquippable ? '' : 'bg-slate-900 border-slate-700 text-slate-400'
                            }`}
                            style={
                              isEquippable
                                ? {
                                    backgroundColor: def.theme.pillBg,
                                    borderColor: def.theme.pillBorder,
                                    color: def.theme.pillText,
                                  }
                                : undefined
                            }
                          >
                            {rarity.label}
                          </span>
                          <h3
                            className={`text-sm font-black leading-tight ${
                              isEquippable ? 'text-slate-50' : 'text-slate-300'
                            }`}
                          >
                            {def.name}
                          </h3>
                        </div>
                        <p className="text-[10.5px] text-slate-400 mt-1 leading-snug">
                          {def.description}
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-1">
                        <span
                          className={`text-[9px] font-extrabold px-1.5 py-0.5 rounded-full border shrink-0 ${
                            isEquippable ? '' : 'bg-slate-900 border-slate-700 text-slate-400'
                          }`}
                          style={
                            isEquippable
                              ? {
                                  backgroundColor: def.theme.pillBg,
                                  borderColor: def.theme.pillBorder,
                                  color: def.theme.pillText,
                                }
                              : undefined
                          }
                        >
                          {rarity.label}
                        </span>

                        {isEquippable && owned && def.displayMode !== 'milestone' ? (
                          <span
                            className="text-[9.5px] font-mono font-extrabold px-1.5 py-0.5 rounded-md border shrink-0"
                            style={{
                              backgroundColor: def.theme.pillBg,
                              borderColor: def.theme.pillBorder,
                              color: def.theme.pillText,
                            }}
                          >
                            {unlockedCountChip}
                          </span>
                        ) : !isEquippable ? (
                          <span className="inline-flex items-center gap-0.5 text-[9px] font-bold text-slate-500 shrink-0">
                            <Lock className="w-2.5 h-2.5" />
                            <span>미획득</span>
                          </span>
                        ) : null}
                      </div>

                      <div className="flex justify-center py-0.5">
                        <div
                          className={`relative w-16 h-16 rounded-2xl border flex items-center justify-center transition ${
                            isEquippable ? '' : 'bg-slate-900/90 border-slate-800/90'
                          }`}
                          style={
                            isEquippable
                              ? {
                                  backgroundColor: def.theme.pillBg,
                                  borderColor: def.theme.pillBorder,
                                  boxShadow: `0 0 18px -4px ${def.theme.glowColor}`,
                                }
                              : undefined
                          }
                        >
                          <BadgeIcon badgeId={def.id} size="lg" locked={!isEquippable} />
                        </div>
                      </div>

                      <div className="text-center">
                        <h3
                          className={`text-xs sm:text-[13px] font-black leading-tight ${
                            isEquippable ? 'text-slate-50' : 'text-slate-300'
                          }`}
                        >
                          {def.name}
                        </h3>
                        <p className="text-[10px] text-slate-400 mt-1 leading-snug text-left">
                          {def.description}
                        </p>
                      </div>
                    </div>
                  )}

                  {/* Bottom: Weekly Special / Unlocked Record + Equip CTA / Locked Progress Bar */}
                  {isWeekly ? (
                    <div className="space-y-1.5 pt-1 border-t border-white/10">
                      {weeklyActive && owned?.metadata && (
                        <div className="rounded-xl bg-slate-950/80 border border-amber-400/50 px-2.5 py-2 flex items-center justify-between gap-2 text-[11px]">
                          <span className="inline-flex items-center gap-1.5 font-extrabold text-amber-200 min-w-0">
                            <Crown className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                            <span className="truncate">
                              {owned.metadata.week_label_full} Top 100
                              {owned.metadata.rank ? ` (${owned.metadata.rank}위)` : ''}
                            </span>
                          </span>
                          {owned.metadata.expires_at && (
                            <span className="text-[10px] text-slate-400 font-mono shrink-0">
                              ~{formatUnlockedDate(owned.metadata.expires_at)}
                            </span>
                          )}
                        </div>
                      )}

                      {hasWeeklyHistory && owned?.metadata && (
                        <div className="rounded-xl bg-slate-900/90 border border-amber-500/30 px-2.5 py-1.5 flex items-center gap-1.5 text-[10.5px] font-bold text-amber-200/90">
                          <Sparkles className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                          <span>
                            역대 최고: {owned.metadata.best_week_label ?? '-'}{' '}
                            {owned.metadata.best_rank ? `${owned.metadata.best_rank}위` : ''} · 총{' '}
                            {owned.metadata.total_weeks ?? 1}회 입상
                          </span>
                        </div>
                      )}

                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        {!weeklyActive ? (
                          <span className="text-[10px] text-slate-400">
                            {hasWeeklyHistory
                              ? '기간 만료 · 다음 주간 결산 Top 100 재진입 시 재활성화'
                              : `현재 조건: 공식 랭크 ${Math.min(myProfile?.games_played ?? 0, 10)}/10판 · 1,100 LP 이상`}
                          </span>
                        ) : (
                          <span className="text-[10px] text-amber-300/90 font-semibold">
                            7일간 테이블·리더보드에 장착 가능
                          </span>
                        )}

                        {isEquippable && (
                          <button
                            type="button"
                            disabled={busyBadgeId === def.id}
                            onClick={() => void handleToggleEquip(def.id)}
                            className={`min-h-[34px] px-3 py-1 rounded-xl text-[11px] font-extrabold border shrink-0 active:scale-95 disabled:opacity-50 touch-manipulation transition inline-flex items-center gap-1 ${
                              isEquipped
                                ? 'bg-emerald-500/20 border-emerald-400/65 text-emerald-200 hover:bg-rose-950/60 hover:border-rose-400/50 hover:text-rose-200'
                                : 'bg-amber-400 hover:bg-amber-300 border-amber-300 text-slate-950'
                            }`}
                          >
                            {isEquipped ? (
                              <>
                                <Check className="w-3 h-3" />
                                <span>장착 중 · 해제</span>
                              </>
                            ) : (
                              <span>{busyBadgeId === def.id ? '...' : '장착하기'}</span>
                            )}
                          </button>
                        )}
                      </div>
                    </div>
                  ) : isEquippable && owned ? (
                    <div className="space-y-1.5 pt-1.5 border-t border-white/10">
                      <div className="flex items-center justify-between gap-1 text-[9.5px] text-slate-300">
                        <span className="inline-flex items-center gap-0.5 truncate">
                          <Calendar className="w-2.5 h-2.5 text-slate-400 shrink-0" />
                          <span className="truncate">{formatUnlockedDate(owned.unlocked_at)}</span>
                        </span>
                        {def.displayMode === 'milestone' && (
                          <span
                            className="font-bold shrink-0"
                            style={{ color: def.theme.accentColor }}
                          >
                            달성 완료
                          </span>
                        )}
                      </div>

                      <button
                        type="button"
                        disabled={busyBadgeId === def.id}
                        onClick={() => void handleToggleEquip(def.id)}
                        className={`w-full min-h-[32px] px-2 py-1 rounded-xl text-[10.5px] font-extrabold border active:scale-95 disabled:opacity-50 touch-manipulation transition inline-flex items-center justify-center gap-1 ${
                          isEquipped
                            ? 'bg-emerald-500/20 border-emerald-400/65 text-emerald-200 hover:bg-rose-950/60 hover:border-rose-400/50 hover:text-rose-200'
                            : 'bg-amber-400 hover:bg-amber-300 border-amber-300 text-slate-950'
                        }`}
                      >
                        {isEquipped ? (
                          <>
                            <Check className="w-3 h-3 shrink-0" />
                            <span>장착 중 · 해제</span>
                          </>
                        ) : (
                          <span>{busyBadgeId === def.id ? '...' : '장착하기'}</span>
                        )}
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-1 pt-1">
                      <div className="flex items-center justify-between text-[10px]">
                        <span className="text-slate-500 font-medium">진행도</span>
                        <span className="font-mono font-bold text-slate-200">
                          {clampedVal.toLocaleString()} / {def.target.toLocaleString()}
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-slate-900 overflow-hidden">
                        <div
                          className="h-full rounded-full transition-all"
                          style={{
                            width: `${progressPct}%`,
                            background: `linear-gradient(90deg, ${def.theme.accentColor}, ${def.theme.secondaryColor})`,
                          }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="pt-1 text-center text-[10.5px] text-slate-500 flex items-center justify-center gap-1">
            <Award className="w-3.5 h-3.5 shrink-0" />
            <span>
              모든 훈장 진행도와 누적 횟수는 공식 랭크전 종료 시 서버 검증 후 일괄 반영됩니다.
            </span>
          </div>
        </div>
      </div>

      {/* Trump Card Tier LP Reference Modal */}
      <TierGuideModal
        isOpen={isTierGuideOpen}
        currentLp={myLp}
        onClose={() => setIsTierGuideOpen(false)}
      />
    </div>
  );
}
