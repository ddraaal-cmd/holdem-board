import { useState, type ReactNode } from 'react';
import {
  Bot,
  Check,
  Copy,
  Crown,
  Link2,
  LogOut,
  Play,
  Plus,
  Sparkles,
  Timer,
  Trash2,
  Users,
} from 'lucide-react';
import { getRoomBadgeKind, MODE_LABELS } from '../constants/branding';
import { canDisplayRoomCode } from '../lib/roomAccess';
import {
  FRIENDLY_TURN_TIMER_OPTION_META,
  type FriendlyTurnTimerSeconds,
  formatTurnTimerLabel,
  getFriendlyTurnTimerMeta,
  resolveRoomTurnTimerSeconds,
} from '../lib/turnTimer';
import type { Player, Room, RoomPlayerPublicMeta } from '../types/game';
import { ArenaStageRings } from './ArenaStageRings';
import { SoundToggleButton } from './SoundToggleButton';
import { TierEmblem } from './TierEmblem';

interface WaitingLobbyProps {
  room: Room;
  players: Player[];
  roomPlayerMetaByUserId?: Record<string, RoomPlayerPublicMeta>;
  me: Player | null;
  isHost: boolean;
  isBusy: boolean;
  error: string | null;
  chatHeaderButton?: ReactNode;
  onUpdateTurnTimer: (seconds: FriendlyTurnTimerSeconds) => Promise<void>;
  onAddBot: () => Promise<void>;
  onRemoveBot: (playerId: string) => Promise<void>;
  onStartGame: () => Promise<void>;
  onLeaveRoom: () => Promise<void>;
}

export function WaitingLobby({
  room,
  players,
  roomPlayerMetaByUserId = {},
  me,
  isHost,
  isBusy,
  error,
  chatHeaderButton,
  onUpdateTurnTimer,
  onAddBot,
  onRemoveBot,
  onStartGame,
  onLeaveRoom,
}: WaitingLobbyProps) {
  const [copiedType, setCopiedType] = useState<'code' | 'link' | null>(null);

  const copyText = async (text: string, type: 'code' | 'link') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedType(type);
      setTimeout(() => setCopiedType(null), 1800);
    } catch {
      // Fallback ignored
    }
  };

  const isFriendlyOnline = room.game_mode === 'online' && !room.is_ranked;
  const effectiveTurnTimer = resolveRoomTurnTimerSeconds(room);
  const effectiveTurnTimerLabel = formatTurnTimerLabel(effectiveTurnTimer);
  const friendlyTimerMeta = isFriendlyOnline ? getFriendlyTurnTimerMeta(effectiveTurnTimer) : null;
  const inviteMode = isFriendlyOnline ? 'friendly' : 'offline';
  const inviteUrl = `${window.location.origin}/?room=${room.code}&mode=${inviteMode}`;
  const showRoomCodeCard = canDisplayRoomCode(room);
  const maxPlayers = room.game_mode === 'online' ? 6 : 8;
  const canStart = players.length >= 2 && players.length <= maxPlayers;
  const isRoomFull = players.length >= maxPlayers;
  const badgeKind = getRoomBadgeKind(room.game_mode, room.is_ranked);

  return (
    <div className="min-h-dvh arena-stage-base relative isolate w-full">
      {/* Dedicated Non-Interactive Arena Background Layer (Top Spotlight + Concentric Rings) */}
      <ArenaStageRings variant="waiting" />

      <div className="relative z-10 bg-transparent min-h-dvh flex flex-col max-w-md md:max-w-xl mx-auto px-4 pt-4 pb-[var(--safe-bottom-netlify)] md:pb-8">
        {/* Top Bar */}
        <header className="flex items-center justify-between gap-2 mb-4">
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <span className="inline-block w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0" />
            <span className="text-sm font-extrabold text-slate-100">대기실</span>
            <span
              className={`text-[10.5px] font-bold px-2 py-0.5 rounded-md border ${
                badgeKind === 'ranked'
                  ? 'bg-[#D4B982]/14 border-[#D4B982]/35 text-[#D4B982]'
                  : 'bg-emerald-500/12 border-emerald-400/30 text-emerald-200'
              }`}
            >
              {MODE_LABELS[badgeKind]}
            </span>
            {room.game_mode === 'online' && effectiveTurnTimerLabel && (
              <span className="inline-flex items-center gap-1 text-[10.5px] font-bold px-2 py-0.5 rounded-md bg-white/[0.05] border border-white/10 text-slate-200">
                <Timer className="w-3 h-3 text-[#D4B982]" />
                {effectiveTurnTimerLabel}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0 overflow-visible">
            {chatHeaderButton}
            <SoundToggleButton variant="icon" />
            <button
              type="button"
              onClick={onLeaveRoom}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold text-slate-300 hover:text-white bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 active:scale-95 touch-manipulation transition"
            >
              <LogOut className="w-3.5 h-3.5" />
              나가기
            </button>
          </div>
        </header>

        {/* Room Code Card (Private Waiting Room ONLY) */}
        {showRoomCodeCard && (
          <section className="rounded-2xl arena-panel p-4 text-center shadow-[0_14px_36px_rgba(0,0,0,0.42)] mb-3.5">
            <div className="text-[11px] font-bold text-emerald-300/90 uppercase tracking-[0.14em]">
              방 코드 공유
            </div>
            <div className="mt-1.5 text-4xl font-mono font-black tracking-[0.24em] text-[#D4B982]">
              {room.code}
            </div>
            <div className="mt-3.5 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => copyText(room.code, 'code')}
                className="min-h-[40px] flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-xs font-bold text-slate-100 active:scale-[0.98] touch-manipulation transition"
              >
                {copiedType === 'code' ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                    코드 복사됨
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5 text-[#D4B982]" />
                    방 코드 복사
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => copyText(inviteUrl, 'link')}
                className="min-h-[40px] flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/22 border border-emerald-400/35 text-xs font-bold text-emerald-100 active:scale-[0.98] touch-manipulation transition"
              >
                {copiedType === 'link' ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-300" />
                    링크 복사됨
                  </>
                ) : (
                  <>
                    <Link2 className="w-3.5 h-3.5 text-emerald-300" />
                    초대 링크 복사
                  </>
                )}
              </button>
            </div>
          </section>
        )}

        {/* Friendly-Only Waiting Room Turn Timer Settings (Host Editable / Guest Live Sync) */}
        {isFriendlyOnline && effectiveTurnTimer !== null && (
          <section className="rounded-2xl arena-panel p-3.5 mb-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs sm:text-sm font-bold text-slate-100">
                <Timer className="w-4 h-4 text-[#D4B982] shrink-0" />
                <span>턴 제한 시간</span>
              </div>
              {!isHost && (
                <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-md bg-emerald-500/12 border border-emerald-400/30 text-emerald-200">
                  {effectiveTurnTimerLabel}
                  {friendlyTimerMeta ? ` (${friendlyTimerMeta.tag})` : ''} · 방장 설정
                </span>
              )}
            </div>

            {isHost && (
              <div
                className="grid grid-cols-3 gap-1.5"
                role="radiogroup"
                aria-label="대기실 친선전 턴 제한 시간 설정"
              >
                {FRIENDLY_TURN_TIMER_OPTION_META.map((opt) => {
                  const isSelected = effectiveTurnTimer === opt.seconds;
                  return (
                    <button
                      key={opt.seconds}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      disabled={isBusy}
                      onClick={() => {
                        if (!isSelected) {
                          void onUpdateTurnTimer(opt.seconds);
                        }
                      }}
                      className={`min-h-[40px] px-2 py-1.5 rounded-xl border text-xs font-extrabold whitespace-nowrap active:scale-[0.98] disabled:opacity-50 touch-manipulation transition ${
                        isSelected
                          ? 'bg-emerald-500/18 border-emerald-400/55 text-emerald-100'
                          : 'bg-[#061317]/65 border-white/10 text-slate-300 hover:border-white/20'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Participants List */}
        <section className="flex-1 rounded-2xl arena-panel p-4 mb-4 flex flex-col">
          <div className="flex items-center justify-between gap-2 mb-3">
            <div className="flex items-center gap-2 text-sm font-bold text-slate-100">
              <Users className="w-4 h-4 text-emerald-400" />
              <span>참가자 목록</span>
              <span className="text-xs font-mono font-bold px-2 py-0.5 rounded-md bg-[#061317]/80 border border-white/10 text-[#D4B982]">
                {players.length} / {maxPlayers}명
              </span>
            </div>

            {/* Host-Only AI Bot Invite Button (Private Friendly Online Room ONLY) */}
            {isFriendlyOnline && isHost && (
              <button
                type="button"
                disabled={isBusy || isRoomFull}
                onClick={() => void onAddBot()}
                className={`min-h-[34px] inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold border active:scale-95 touch-manipulation transition shrink-0 ${
                  isRoomFull
                    ? 'bg-white/[0.03] border-white/10 text-slate-500 cursor-not-allowed'
                    : 'bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-400/35 text-emerald-200 disabled:opacity-50'
                }`}
              >
                <Plus className="w-3.5 h-3.5 shrink-0" />
                <span>{isRoomFull ? '최대 6인' : 'AI 봇 초대'}</span>
              </button>
            )}
          </div>

          {/* Solo Host Onboarding Hint */}
          {isFriendlyOnline && players.length === 1 && (
            <div className="mb-3 rounded-xl bg-emerald-500/10 border border-emerald-400/25 px-3 py-2 flex items-center gap-2 text-xs text-emerald-100">
              <Sparkles className="w-4 h-4 text-[#D4B982] shrink-0" />
              <span>AI 봇을 초대해 혼자 바로 연습할 수 있어요.</span>
            </div>
          )}

          <div className="space-y-2">
            {players.map((p) => {
              const isRoomHost = !p.is_bot && p.user_id === room.host_user_id;
              const isMe = me?.id === p.id;
              const playerMeta =
                !p.is_bot && p.user_id ? roomPlayerMetaByUserId[p.user_id] ?? null : null;
              const showTierEmblem = room.game_mode === 'online' && !p.is_bot;

              return (
                <div
                  key={p.id}
                  className={`flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border ${
                    isMe
                      ? 'bg-emerald-500/12 border-emerald-400/35'
                      : 'bg-[#061317]/65 border-white/[0.08]'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`w-7 h-7 rounded-lg border flex items-center justify-center text-xs font-mono font-bold shrink-0 ${
                        p.is_bot
                          ? 'bg-white/[0.04] border-white/12 text-emerald-300'
                          : isMe
                            ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-200'
                            : 'bg-white/[0.04] border-white/10 text-slate-300'
                      }`}
                    >
                      {p.is_bot ? <Bot className="w-3.5 h-3.5" /> : p.seat_index + 1}
                    </span>

                    {showTierEmblem && (
                      <TierEmblem lp={playerMeta?.lp ?? 1000} size="xs" />
                    )}

                    <span className="font-bold text-sm text-slate-100 truncate">
                      {p.nickname}
                    </span>

                    {isMe && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-emerald-500/18 text-emerald-200 border border-emerald-400/30 shrink-0">
                        나
                      </span>
                    )}
                    {isRoomHost && (
                      <span className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-[#D4B982]/14 text-[#D4B982] border border-[#D4B982]/35 shrink-0">
                        <Crown className="w-3 h-3" />
                        방장
                      </span>
                    )}
                    {p.is_bot && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-white/[0.06] text-slate-300 border border-white/12 shrink-0">
                        AI
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-xs font-mono text-slate-400">1,000 칩</span>
                    {isFriendlyOnline && isHost && p.is_bot && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void onRemoveBot(p.id)}
                        aria-label={`${p.nickname} 제거`}
                        className="inline-flex items-center gap-0.5 px-2 py-1 rounded-lg bg-rose-950/65 hover:bg-rose-900/70 border border-rose-500/35 text-[10px] font-bold text-rose-200 active:scale-95 disabled:opacity-40 touch-manipulation transition"
                      >
                        <Trash2 className="w-3 h-3" />
                        <span>제거</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="mt-auto pt-3.5">
            <div className="rounded-xl arena-inset px-3 py-2.5 text-[11px] text-slate-400 space-y-1">
              <div>• 블라인드 5/10 시작 · 매 8핸드 상승 (최대 100/200)</div>
              {room.game_mode === 'online' && effectiveTurnTimer !== null && (
                <div className="text-[#D4B982]/90">• 턴 2회 연속 초과 시 자동 자리 비움</div>
              )}
            </div>
          </div>
        </section>

        {error && (
          <div className="mb-3 rounded-xl bg-rose-950/70 border border-rose-500/35 px-3.5 py-2.5 text-xs text-rose-200">
            {error}
          </div>
        )}

        {/* Start Button (Dimensional Emerald CTA, safely cleared above Netlify badge) */}
        {isHost ? (
          <button
            type="button"
            disabled={!canStart || isBusy}
            onClick={onStartGame}
            className="w-full min-h-[50px] py-3.5 rounded-xl arena-cta-emerald font-black text-base flex items-center justify-center gap-2 disabled:opacity-40 disabled:pointer-events-none touch-manipulation transition"
          >
            <Play className="w-4.5 h-4.5 fill-current" />
            {isBusy
              ? '게임 시작 중...'
              : canStart
                ? `게임 시작하기 (${players.length}명)`
                : '최소 2명이 모여야 시작할 수 있습니다'}
          </button>
        ) : (
          <div className="w-full min-h-[50px] py-3.5 rounded-xl text-center text-sm font-semibold text-slate-300 arena-panel flex items-center justify-center">
            방장이 게임을 시작하길 기다리는 중...
          </div>
        )}
      </div>
    </div>
  );
}
