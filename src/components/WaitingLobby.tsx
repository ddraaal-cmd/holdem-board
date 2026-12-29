import { useState } from 'react';
import { Check, Copy, Crown, Link2, LogOut, Play, Timer, Users } from 'lucide-react';
import { getRoomBadgeKind, MODE_LABELS } from '../constants/branding';
import type { Player, Room } from '../types/game';

interface WaitingLobbyProps {
  room: Room;
  players: Player[];
  me: Player | null;
  isHost: boolean;
  isBusy: boolean;
  error: string | null;
  onStartGame: () => Promise<void>;
  onLeaveRoom: () => Promise<void>;
}

export function WaitingLobby({
  room,
  players,
  me,
  isHost,
  isBusy,
  error,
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

  const inviteUrl = `${window.location.origin}/?room=${room.code}`;
  const maxPlayers = room.game_mode === 'online' ? 6 : 8;
  const canStart = players.length >= 2 && players.length <= maxPlayers;

  return (
    <div className="min-h-dvh flex flex-col max-w-md md:max-w-xl mx-auto px-4 pt-5 pb-[calc(3.75rem+env(safe-area-inset-bottom))] md:pb-8">
      {/* Top Bar */}
      <div className="flex items-center justify-between mb-5">
        <div className="flex items-center gap-2">
          <span className="inline-block w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse" />
          <span className="text-sm font-semibold text-slate-200">대기실</span>
          {(() => {
            const badgeKind = getRoomBadgeKind(room.game_mode, room.is_ranked);
            const badgeClass =
              badgeKind === 'ranked'
                ? 'bg-amber-400/20 border-amber-400/50 text-amber-300'
                : badgeKind === 'friendly'
                  ? 'bg-slate-800/90 border-slate-600/80 text-slate-300'
                  : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300';
            return (
              <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${badgeClass}`}>
                {MODE_LABELS[badgeKind]}
              </span>
            );
          })()}
          {room.game_mode === 'online' && room.turn_timer_seconds && (
            <span className="inline-flex items-center gap-0.5 text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/40 text-amber-300">
              <Timer className="w-3 h-3" />
              {room.turn_timer_seconds}초
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onLeaveRoom}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium text-slate-400 hover:text-slate-200 bg-slate-900/80 border border-slate-800"
        >
          <LogOut className="w-3.5 h-3.5" />
          나가기
        </button>
      </div>

      {/* Room Code Card */}
      <div className="rounded-3xl bg-gradient-to-b from-emerald-950/75 to-slate-900/90 border border-emerald-700/50 p-5 text-center shadow-xl mb-5">
        <div className="text-xs font-medium text-emerald-300/90 uppercase tracking-wider">
          방 코드 공유
        </div>
        <div className="mt-2 text-4xl font-mono font-extrabold tracking-[0.25em] text-amber-300">
          {room.code}
        </div>
        <div className="mt-4 grid grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={() => copyText(room.code, 'code')}
            className="flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-xl bg-slate-900/90 border border-slate-700/80 text-xs font-semibold text-slate-100 active:scale-[0.98] transition"
          >
            {copiedType === 'code' ? (
              <>
                <Check className="w-4 h-4 text-emerald-400" />
                코드 복사됨
              </>
            ) : (
              <>
                <Copy className="w-4 h-4 text-amber-400" />
                방 코드 복사
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => copyText(inviteUrl, 'link')}
            className="flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-xl bg-emerald-800/50 border border-emerald-600/50 text-xs font-semibold text-emerald-100 active:scale-[0.98] transition"
          >
            {copiedType === 'link' ? (
              <>
                <Check className="w-4 h-4 text-emerald-300" />
                링크 복사됨
              </>
            ) : (
              <>
                <Link2 className="w-4 h-4 text-emerald-300" />
                초대 링크 복사
              </>
            )}
          </button>
        </div>
      </div>

      {/* Players List */}
      <div className="flex-1 rounded-3xl bg-slate-900/75 border border-slate-800 p-4 mb-5">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-200">
            <Users className="w-4 h-4 text-emerald-400" />
            참가자 목록
          </div>
          <span className="text-xs font-mono font-semibold px-2.5 py-0.5 rounded-full bg-slate-800 text-amber-300">
            {players.length} / {maxPlayers}명
          </span>
        </div>

        <div className="space-y-2">
          {players.map((p) => {
            const isRoomHost = p.user_id === room.host_user_id;
            const isMe = me?.id === p.id;
            return (
              <div
                key={p.id}
                className={`flex items-center justify-between px-3.5 py-3 rounded-2xl border ${
                  isMe
                    ? 'bg-emerald-950/50 border-emerald-600/50'
                    : 'bg-slate-950/60 border-slate-800/80'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="w-7 h-7 rounded-full bg-slate-800 border border-slate-700 flex items-center justify-center text-xs font-mono font-bold text-slate-300 shrink-0">
                    {p.seat_index + 1}
                  </span>
                  <span className="font-semibold text-sm text-slate-100 truncate">
                    {p.nickname}
                  </span>
                  {isMe && (
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                      나
                    </span>
                  )}
                  {isRoomHost && (
                    <span className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30">
                      <Crown className="w-3 h-3" />
                      방장
                    </span>
                  )}
                </div>
                <span className="text-xs font-mono text-slate-400 shrink-0">1,000 칩</span>
              </div>
            );
          })}
        </div>

        <div className="mt-4 rounded-2xl bg-slate-950/60 border border-slate-800/70 p-3 text-xs text-slate-400 space-y-1">
          <div>• 시작 칩: 1,000 · 시작 블라인드: 5 / 10</div>
          <div>• 매 8핸드 완료마다 블라인드 자동 상승 (최대 100 / 200)</div>
          <div>• 2인부터 시작 가능 (헤즈업 블라인드 반전 규칙 자동 적용)</div>
          {room.game_mode === 'online' && room.turn_timer_seconds && (
            <div className="text-amber-300/90">
              • 턴 제한 {room.turn_timer_seconds}초 · 2회 연속 초과 시 자동 자리 비움
            </div>
          )}
        </div>
      </div>

      {error && (
        <div className="mb-3 rounded-xl bg-rose-950/70 border border-rose-500/40 px-3.5 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Start Button */}
      {isHost ? (
        <button
          type="button"
          disabled={!canStart || isBusy}
          onClick={onStartGame}
          className="w-full py-4 rounded-2xl font-bold text-base flex items-center justify-center gap-2 bg-gradient-to-r from-amber-500 to-amber-400 hover:from-amber-400 hover:to-amber-300 text-slate-950 shadow-lg shadow-amber-950/50 disabled:opacity-40 disabled:pointer-events-none active:scale-[0.99] transition"
        >
          <Play className="w-5 h-5 fill-slate-950" />
          {isBusy
            ? '게임 시작 중...'
            : canStart
              ? `게임 시작하기 (${players.length}명)`
              : '최소 2명이 모여야 시작할 수 있습니다'}
        </button>
      ) : (
        <div className="w-full py-4 rounded-2xl text-center text-sm font-medium text-slate-300 bg-slate-900/90 border border-slate-800">
          방장이 게임을 시작하길 기다리는 중...
        </div>
      )}
    </div>
  );
}
