import { useRef, useState, type ClipboardEvent, type FormEvent } from 'react';
import { AlertTriangle, Award, Coins, LogIn, PlusCircle, Spade, Timer } from 'lucide-react';
import type { GameMode, PlayerProfile } from '../types/game';
import { loadLastNickname } from '../lib/storage';
import { isSupabaseConfigured } from '../lib/supabase';

interface EntryScreenProps {
  initialRoomCode: string;
  myProfile: PlayerProfile | null;
  isBusy: boolean;
  error: string | null;
  onSyncProfile: (nickname: string) => Promise<void>;
  onCreateRoom: (
    nickname: string,
    gameMode: GameMode,
    turnTimerSeconds: number | null,
  ) => Promise<void>;
  onJoinRoom: (code: string, nickname: string) => Promise<void>;
  onClearError: () => void;
}

export function EntryScreen({
  initialRoomCode,
  myProfile,
  isBusy,
  error,
  onSyncProfile,
  onCreateRoom,
  onJoinRoom,
  onClearError,
}: EntryScreenProps) {
  const [mode, setMode] = useState<'create' | 'join'>(initialRoomCode ? 'join' : 'create');
  const [gameMode, setGameMode] = useState<GameMode>('offline');
  const [enableTurnTimer, setEnableTurnTimer] = useState(false);
  const [nickname, setNickname] = useState(() => loadLastNickname());
  const [roomCode, setRoomCode] = useState(() =>
    initialRoomCode.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 6),
  );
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
      const timerSeconds = gameMode === 'online' && enableTurnTimer ? 25 : null;
      await onCreateRoom(cleanNick, gameMode, timerSeconds);
    } else {
      setRoomCode(cleanCode);
      await onJoinRoom(cleanCode, cleanNick);
    }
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
                {myProfile.games_played}전 {myProfile.first_place_count}승
              </div>
            </div>
          </div>

          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-amber-400/15 border border-amber-400/45 text-xs font-mono font-extrabold text-amber-300 shrink-0">
            {myProfile.lp.toLocaleString()} LP
          </span>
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

      {/* Main Card */}
      <div className="rounded-3xl bg-slate-900/85 border border-emerald-800/50 shadow-2xl shadow-black/50 p-5 backdrop-blur">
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

              {/* Online Mode Only: Optional 25s Turn Timer Toggle (default OFF for friendly rooms) */}
              {gameMode === 'online' && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={enableTurnTimer}
                  onClick={() => setEnableTurnTimer((prev) => !prev)}
                  className={`mt-2.5 w-full flex items-center justify-between gap-2 rounded-2xl border px-3.5 py-2.5 text-left transition touch-manipulation ${
                    enableTurnTimer
                      ? 'bg-sky-950/60 border-sky-400/60 text-sky-100'
                      : 'bg-slate-950/70 border-slate-800 text-slate-300 hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Timer
                      className={`w-4 h-4 shrink-0 ${
                        enableTurnTimer ? 'text-amber-300' : 'text-slate-500'
                      }`}
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-bold">턴 타이머 (25초)</div>
                      <div className="text-[10px] text-slate-400 truncate">
                        시간 초과 시 자동 체크/폴드 · 2회 시 자리 비움
                      </div>
                    </div>
                  </div>
                  <span
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                      enableTurnTimer ? 'bg-emerald-500' : 'bg-slate-700'
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                        enableTurnTimer ? 'translate-x-4.5' : 'translate-x-1'
                      }`}
                    />
                  </span>
                </button>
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
          <div className="text-slate-200 font-bold text-xs">2 ~ 8인</div>
          <div className="mt-0.5">자동 재접속</div>
        </div>
      </div>
    </div>
  );
}
