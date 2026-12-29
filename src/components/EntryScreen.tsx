import { useRef, useState, type ClipboardEvent, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Award,
  Coins,
  LogIn,
  PlusCircle,
  RotateCcw,
  Shield,
  Spade,
  Timer,
} from 'lucide-react';
import type { ActiveRankedRoomInfo, GameMode, PlayerProfile } from '../types/game';
import type { RankedQueueViewState } from '../hooks/useHoldemRoom';
import { loadLastNickname } from '../lib/storage';
import { isSupabaseConfigured } from '../lib/supabase';
import { RankedQueueModal } from './RankedQueueModal';

interface EntryScreenProps {
  initialRoomCode: string;
  myProfile: PlayerProfile | null;
  activeRankedRoom: ActiveRankedRoomInfo | null;
  rankedQueue: RankedQueueViewState;
  isBusy: boolean;
  error: string | null;
  onSyncProfile: (nickname: string) => Promise<void>;
  onCreateRoom: (nickname: string, gameMode: GameMode) => Promise<void>;
  onJoinRoom: (code: string, nickname: string) => Promise<void>;
  onJoinRankedQueue: (nickname: string) => Promise<void>;
  onCancelRankedQueue: () => Promise<void>;
  onRejoinActiveRankedRoom: () => Promise<void>;
  onClearError: () => void;
}

export function EntryScreen({
  initialRoomCode,
  myProfile,
  activeRankedRoom,
  rankedQueue,
  isBusy,
  error,
  onSyncProfile,
  onCreateRoom,
  onJoinRoom,
  onJoinRankedQueue,
  onCancelRankedQueue,
  onRejoinActiveRankedRoom,
  onClearError,
}: EntryScreenProps) {
  const [mode, setMode] = useState<'create' | 'join'>(initialRoomCode ? 'join' : 'create');
  const [gameMode, setGameMode] = useState<GameMode>('offline');
  const [nickname, setNickname] = useState(() => loadLastNickname());
  const [roomCode, setRoomCode] = useState(() =>
    initialRoomCode.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 6),
  );
  const nicknameInputRef = useRef<HTMLInputElement | null>(null);
  const isComposingCodeRef = useRef(false);

  const sanitizeRoomCode = (raw: string) =>
    raw.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 6);

  const normalizedRoomCode = sanitizeRoomCode(roomCode);

  const handleRoomCodePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text');
    if (!pasted) return;
    e.preventDefault();
    isComposingCodeRef.current = false;
    setRoomCode(sanitizeRoomCode(pasted));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const cleanNick = nickname.trim();
    const cleanCode = sanitizeRoomCode(roomCode);
    if (!cleanNick) return;
    if (mode === 'create') {
      await onCreateRoom(cleanNick, gameMode);
    } else {
      setRoomCode(cleanCode);
      await onJoinRoom(cleanCode, cleanNick);
    }
  };

  const handleRankedMatchClick = () => {
    const effectiveNick = nickname.trim() || myProfile?.nickname?.trim() || '';
    if (!effectiveNick) {
      nicknameInputRef.current?.focus();
      void onJoinRankedQueue('');
      return;
    }
    if (!nickname.trim()) {
      setNickname(effectiveNick);
    }
    void onJoinRankedQueue(effectiveNick);
  };

  return (
    <div className="min-h-dvh flex flex-col justify-center px-5 py-8 max-w-md mx-auto">
      {/* Brand Header */}
      <div className="text-center mb-6">
        <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl bg-gradient-to-br from-emerald-800/80 to-slate-900 border border-amber-400/40 shadow-lg shadow-emerald-950/60 mb-3">
          <Spade className="w-7 h-7 text-amber-400 fill-amber-400/20" />
        </div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-50">
          오프라인 홀덤 베팅 보드
        </h1>
        <p className="text-sm text-slate-400 mt-1">
          오프라인 칩 보드 & 온라인 카드 실시간 동기화
        </p>
      </div>

      {/* Compact My Rank Profile Summary Bar */}
      {myProfile && (
        <div className="mb-4 rounded-2xl bg-slate-900/90 border border-amber-500/35 px-3.5 py-2.5 flex items-center justify-between gap-2 shadow-md shadow-black/40">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-8 h-8 rounded-xl bg-amber-400/15 border border-amber-400/40 flex items-center justify-center shrink-0">
              <Award className="w-4 h-4 text-amber-300" />
            </span>
            <div className="min-w-0">
              <div className="text-xs font-extrabold text-slate-100 truncate">
                {myProfile.nickname}
              </div>
              <div className="text-[11px] text-slate-400">
                {myProfile.games_played}전 {myProfile.first_place_count}승 · Top3{' '}
                {myProfile.top3_count}
              </div>
            </div>
          </div>

          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-amber-400/15 border border-amber-400/45 text-xs font-mono font-extrabold text-amber-300 shrink-0">
            {myProfile.lp.toLocaleString()} LP
          </span>
        </div>
      )}

      {/* Ranked Matchmaking Entry OR Active Ranked Game Rejoin Banner */}
      {isSupabaseConfigured && (
        <div className="mb-4">
          {activeRankedRoom?.has_active_room && activeRankedRoom.room_id ? (
            <div className="rounded-3xl bg-gradient-to-r from-amber-950/80 via-slate-900 to-rose-950/60 border border-amber-400/60 p-4 shadow-xl shadow-black/50 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-extrabold text-amber-300">
                  <Shield className="w-4 h-4 shrink-0" />
                  <span>진행 중인 랭크 게임이 있습니다</span>
                </div>
                {activeRankedRoom.room_code && (
                  <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded-lg bg-slate-950/80 border border-amber-400/40 text-amber-200">
                    {activeRankedRoom.room_code}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-300 leading-relaxed">
                진행 중인 랭크 게임이 종료되거나 탈락하기 전까지 새 매칭에 참가할 수 없습니다.
              </p>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void onRejoinActiveRankedRoom()}
                className="w-full min-h-[48px] py-3 rounded-2xl font-extrabold text-sm flex items-center justify-center gap-2 bg-gradient-to-r from-amber-500 to-amber-400 hover:from-amber-400 hover:to-amber-300 text-slate-950 shadow-lg shadow-amber-950/60 active:scale-[0.99] disabled:opacity-50 touch-manipulation transition"
              >
                <RotateCcw className="w-4 h-4" />
                <span>{isBusy ? '복귀 중...' : '진행 중인 랭크 게임 복귀하기'}</span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={isBusy || rankedQueue.isSubmitting}
              onClick={handleRankedMatchClick}
              className="w-full rounded-3xl bg-gradient-to-r from-amber-500 via-amber-400 to-yellow-400 hover:from-amber-400 hover:to-yellow-300 p-4 text-left shadow-xl shadow-amber-950/50 active:scale-[0.99] disabled:opacity-50 touch-manipulation transition flex items-center justify-between gap-3"
            >
              <div className="flex items-center gap-3 min-w-0">
                <span className="w-11 h-11 rounded-2xl bg-slate-950/20 border border-slate-950/20 flex items-center justify-center shrink-0">
                  <Shield className="w-5 h-5 text-slate-950" />
                </span>
                <div className="min-w-0">
                  <div className="text-base font-black text-slate-950 leading-tight">
                    랭크 매칭 시작 (6인)
                  </div>
                  <div className="text-[11px] font-semibold text-slate-900/80 mt-0.5 truncate">
                    공개 6인 고정 · 25초 턴 타이머 · 1,000칩 시작
                  </div>
                </div>
              </div>
              <ArrowRight className="w-5 h-5 text-slate-950 shrink-0" />
            </button>
          )}
        </div>
      )}

      {/* Env Warning */}
      {!isSupabaseConfigured && (
        <div className="mb-5 rounded-2xl border border-amber-500/40 bg-amber-950/40 p-4 text-xs text-amber-200 leading-relaxed">
          <div className="flex items-center gap-2 font-semibold text-amber-300 mb-1">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>Supabase 환경 변수 설정 필요</span>
          </div>
          <p>
            프로젝트 루트에 <code className="px-1 py-0.5 rounded bg-slate-900 text-amber-300">.env</code>{' '}
            파일을 만들고 <code className="px-1 py-0.5 rounded bg-slate-900">VITE_SUPABASE_URL</code>과{' '}
            <code className="px-1 py-0.5 rounded bg-slate-900">VITE_SUPABASE_ANON_KEY</code>를 입력한 뒤
            개발 서버를 다시 시작해 주세요.
          </p>
        </div>
      )}

      {/* Friendly Room Card */}
      <div className="rounded-3xl bg-slate-900/85 border border-emerald-800/50 shadow-2xl shadow-black/50 p-5 backdrop-blur">
        <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-3 px-0.5">
          친선전 방 만들기 / 코드 입장
        </div>
        {/* Mode Switch */}
        <div className="grid grid-cols-2 gap-1.5 p-1 rounded-2xl bg-slate-950/80 border border-slate-800 mb-5">
          <button
            type="button"
            onClick={() => {
              setMode('create');
              onClearError();
            }}
            className={`flex items-center justify-center gap-1.5 py-2.5 rounded-xl text-sm font-semibold transition ${
              mode === 'create'
                ? 'bg-emerald-700 text-white shadow'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <PlusCircle className="w-4 h-4" />
            방 만들기
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('join');
              onClearError();
            }}
            className={`flex items-center justify-center gap-1.5 py-2.5 rounded-xl text-sm font-semibold transition ${
              mode === 'join'
                ? 'bg-emerald-700 text-white shadow'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <LogIn className="w-4 h-4" />
            방 입장
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1.5">닉네임</label>
            <input
              ref={nicknameInputRef}
              type="text"
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              onBlur={() => {
                if (nickname.trim()) {
                  void onSyncProfile(nickname);
                }
              }}
              maxLength={20}
              placeholder="테이블에서 쓸 이름 (예: 민수)"
              required
              className="w-full rounded-2xl bg-slate-950/90 border border-slate-700/80 px-4 py-3.5 text-base text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/25"
            />
          </div>

          {mode === 'create' && (
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">게임 모드</label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setGameMode('offline')}
                  className={`flex flex-col items-start rounded-2xl border p-3 text-left transition ${
                    gameMode === 'offline'
                      ? 'bg-emerald-950/80 border-emerald-500 text-emerald-100 shadow-sm shadow-emerald-950'
                      : 'bg-slate-950/70 border-slate-800 text-slate-400 hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-xs font-bold">
                    <Coins className="w-3.5 h-3.5 text-emerald-400" />
                    <span>오프라인 보드</span>
                  </div>
                  <span className="text-[10px] text-slate-400 mt-1 leading-snug">
                    실제 카드 + 칩·베팅 동기화
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setGameMode('online')}
                  className={`flex flex-col items-start rounded-2xl border p-3 text-left transition ${
                    gameMode === 'online'
                      ? 'bg-sky-950/70 border-sky-400 text-sky-100 shadow-sm shadow-sky-950'
                      : 'bg-slate-950/70 border-slate-800 text-slate-400 hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-xs font-bold">
                    <Spade className="w-3.5 h-3.5 text-sky-400" />
                    <span>온라인 카드</span>
                  </div>
                  <span className="text-[10px] text-slate-400 mt-1 leading-snug">
                    자동 딜링 + 서버 족보 정산
                  </span>
                </button>
              </div>

              {/* Online Mode Only: Mandatory 25s Turn Timer Info Notice */}
              {gameMode === 'online' && (
                <div className="mt-2.5 w-full flex items-center gap-2.5 rounded-2xl border border-sky-500/40 bg-sky-950/50 px-3.5 py-2.5 text-left">
                  <Timer className="w-4 h-4 text-amber-300 shrink-0" />
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-sky-100">
                      온라인 모드 턴 타이머 25초 자동 적용
                    </div>
                    <div className="text-[10px] text-slate-300/85 truncate">
                      최대 6인 · 시간 초과 시 자동 체크/폴드 · 5초 자동 다음 핸드
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {mode === 'join' && (
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                방 코드 (6자리)
              </label>
              <input
                type="text"
                inputMode="text"
                autoCapitalize="characters"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                value={roomCode}
                onCompositionStart={() => {
                  isComposingCodeRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  isComposingCodeRef.current = false;
                  setRoomCode(sanitizeRoomCode(e.currentTarget.value));
                }}
                onChange={(e) => {
                  const val = e.target.value;
                  if (isComposingCodeRef.current) {
                    setRoomCode(val);
                  } else {
                    setRoomCode(sanitizeRoomCode(val));
                  }
                }}
                onPaste={handleRoomCodePaste}
                maxLength={6}
                placeholder="예: A7K9P2"
                required
                className="w-full rounded-2xl bg-slate-950/90 border border-slate-700/80 px-4 py-3.5 text-center text-xl font-mono font-bold uppercase tracking-[0.28em] text-amber-300 placeholder:text-slate-600 placeholder:normal-case placeholder:tracking-normal placeholder:font-sans placeholder:text-sm focus:outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/25"
              />
            </div>
          )}

          {error && (
            <div className="rounded-xl bg-rose-950/70 border border-rose-500/40 px-3.5 py-2.5 text-xs text-rose-200">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={
              isBusy ||
              !isSupabaseConfigured ||
              !nickname.trim() ||
              (mode === 'join' && normalizedRoomCode.length !== 6)
            }
            className="w-full py-4 rounded-2xl font-bold text-base bg-gradient-to-r from-emerald-600 to-emerald-500 hover:from-emerald-500 hover:to-emerald-400 active:scale-[0.99] text-white shadow-lg shadow-emerald-950/70 disabled:opacity-45 disabled:pointer-events-none transition"
          >
            {isBusy
              ? '연결 중...'
              : mode === 'create'
                ? '익명으로 방 만들기'
                : '1초 만에 입장하기'}
          </button>
        </form>
      </div>

      {/* Footer Info */}
      <div className="mt-6 grid grid-cols-3 gap-2 text-center text-[11px] text-slate-400">
        <div className="rounded-2xl bg-slate-900/50 border border-slate-800/80 py-2.5 px-2">
          <div className="text-amber-400 font-bold text-xs">1,000 칩</div>
          <div className="mt-0.5">전원 시작 스택</div>
        </div>
        <div className="rounded-2xl bg-slate-900/50 border border-slate-800/80 py-2.5 px-2">
          <div className="text-emerald-400 font-bold text-xs">5 / 10</div>
          <div className="mt-0.5">매 8핸드 업</div>
        </div>
        <div className="rounded-2xl bg-slate-900/50 border border-slate-800/80 py-2.5 px-2">
          <div className="text-slate-200 font-bold text-xs">온라인 6인</div>
          <div className="mt-0.5">오프라인 최대 8인</div>
        </div>
      </div>

      {/* 6-Player Fixed Ranked Matchmaking Queue Overlay */}
      <RankedQueueModal queue={rankedQueue} onCancel={onCancelRankedQueue} />
    </div>
  );
}
