import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Crown,
  Eye,
  EyeOff,
  LogOut,
  Palette,
  RefreshCw,
  Sparkles,
  Timer,
  Trophy,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { getRoomBadgeKind, MODE_LABELS } from '../constants/branding';
import type {
  ActionType,
  HandSettlementRecord,
  MyIceHeartStatus,
  Player,
  PlayerHoleCards,
  Room,
  RoomPlayerPublicMeta,
} from '../types/game';
import { buildRankedBotPublicMeta } from '../lib/botEngine';
import {
  type ActiveSeatBubble,
  findSeatBubbleForPlayer,
} from '../lib/friendlyChat';
import { evaluateHand } from '../lib/poker';
import { getBlindInfoFromRoom, getRoleSeats, STREET_LABELS } from '../lib/pokerEngine';
import { computeExpectedForfeitRank, isPlayerSpectatingEliminated } from '../lib/rankedLp';
import {
  buildShowdownHighlightState,
  formatCompactHandName,
} from '../lib/showdownSequence';
import {
  formatTurnTimerLabel,
  getFriendlyTurnTimerMeta,
  resolveRoomTurnTimerSeconds,
} from '../lib/turnTimer';
import {
  type DeckColorMode,
  loadDeckColorMode,
  saveDeckColorMode,
} from '../lib/uiPrefs';
import { useShowdownSequence } from '../hooks/useShowdownSequence';
import {
  playActionSoundByText,
  playDealCommunity,
  playDealHoleCards,
  playMyTurn,
  playPotWin,
  playTimerWarningBeep,
  useSoundEnabled,
} from '../utils/soundEngine';
import { ActionPanel, type TurnTimerState } from './ActionPanel';
import { BadgeMiniPill } from './BadgeMiniPill';
import {
  BlindEventBanner,
  type BlindBannerEvent,
  type BlindTransitionSnapshot,
  detectBlindBannerTransition,
  extractBlindTransitionSnapshot,
} from './BlindEventBanner';
import { HandRankingsModal } from './HandRankingsModal';
import { IceHeartArmedPill } from './IceHeartHud';
import { OnlineShowdownPanel } from './OnlineShowdownPanel';
import { PlayerBadgePopover } from './PlayerBadgePopover';
import { PlayingCard, type PlayingCardHighlight } from './PlayingCard';
import { SeatSpeechBubble } from './SeatSpeechBubble';
import { ShowdownPanel } from './ShowdownPanel';
import { SoundToggleButton } from './SoundToggleButton';
import { TierEmblem } from './TierEmblem';

interface PokerTableProps {
  room: Room;
  players: Player[];
  holeCardsByPlayerId: Record<string, PlayerHoleCards>;
  currentSettlement: HandSettlementRecord | null;
  myIceHeartStatus: MyIceHeartStatus | null;
  roomPlayerMetaByUserId: Record<string, RoomPlayerPublicMeta>;
  serverClockOffsetMs: number;
  isSettlingOnline: boolean;
  me: Player | null;
  isHost: boolean;
  isBusy: boolean;
  isRealtimeConnected: boolean;
  activeChatBubbles?: Readonly<Record<string, ActiveSeatBubble>>;
  chatHeaderButton?: ReactNode;
  error: string | null;
  onAction: (action: ActionType, raiseTo?: number) => Promise<void>;
  onResolveShowdown: (winnerIds: string[]) => Promise<void>;
  onStartNextHand: () => Promise<void>;
  onAutoStartNextHand: (expectedHandNumber: number) => Promise<void>;
  onTriggerTurnTimeout: () => Promise<void>;
  onToggleSitOut: (sitOut: boolean) => Promise<void>;
  onRefresh: () => Promise<void>;
  onForfeitRankedMatch: () => Promise<void>;
  onLeaveRoom: () => Promise<void>;
}

export function PokerTable({
  room,
  players,
  holeCardsByPlayerId,
  currentSettlement,
  myIceHeartStatus,
  roomPlayerMetaByUserId,
  serverClockOffsetMs,
  isSettlingOnline,
  me,
  isHost,
  isBusy,
  isRealtimeConnected,
  activeChatBubbles,
  chatHeaderButton,
  error,
  onAction,
  onResolveShowdown,
  onStartNextHand,
  onAutoStartNextHand,
  onTriggerTurnTimeout,
  onToggleSitOut,
  onRefresh,
  onForfeitRankedMatch,
  onLeaveRoom,
}: PokerTableProps) {
  const { soundEnabled } = useSoundEnabled();
  const [deckColorMode, setDeckColorMode] = useState<DeckColorMode>(() => loadDeckColorMode());
  const [isMyCardsHidden, setIsMyCardsHidden] = useState(false);
  const [isRankingsOpen, setIsRankingsOpen] = useState(false);
  const [isLeaveModalOpen, setIsLeaveModalOpen] = useState(false);
  const [selectedPopover, setSelectedPopover] = useState<{
    meta: RoomPlayerPublicMeta;
    displayNickname: string;
  } | null>(null);
  const [selectedPotIndex, setSelectedPotIndex] = useState(0);
  const [timerTickNowMs, setTimerTickNowMs] = useState<number>(() => Date.now());
  const [iceHeartPulseNonce, setIceHeartPulseNonce] = useState(0);
  const [activeBlindBanner, setActiveBlindBanner] = useState<BlindBannerEvent | null>(null);
  const lastBeepKeyRef = useRef<string | null>(null);
  const prevArmedRef = useRef<{ roomId: string; isArmed: boolean | null }>({
    roomId: '',
    isArmed: null,
  });
  const prevBlindSnapRef = useRef<BlindTransitionSnapshot | null>(null);
  const blindBannerNonceRef = useRef<number>(0);

  // Reset per-hand UI state when moving to a new hand
  useEffect(() => {
    setSelectedPotIndex(0);
    setIsMyCardsHidden(false);
  }, [room.hand_number]);

  const isOfficialRankedPlaying =
    room.game_mode === 'online' && room.is_ranked === true && room.status === 'playing';
  const myIceHeartSnipeCount = isOfficialRankedPlaying
    ? myIceHeartStatus?.ice_heart_snipe_count ?? 0
    : 0;
  // Re-arms naturally even after 1+ snipes whenever consecutive preflop folds reach >= 3
  const isMyIceHeartArmed =
    isOfficialRankedPlaying &&
    !me?.is_eliminated &&
    (Boolean(myIceHeartStatus?.is_armed) ||
      (myIceHeartStatus?.consecutive_preflop_folds ?? 0) >= 3);

  // Reset arming pulse tracker when switching rooms or leaving ranked play
  useEffect(() => {
    prevArmedRef.current = { roomId: room.id, isArmed: null };
  }, [room.id, isOfficialRankedPlaying]);

  // Ref-based Ice Heart arming pulse detection (toast is owned globally via document.body Portal in App.tsx)
  useEffect(() => {
    if (!isOfficialRankedPlaying || !myIceHeartStatus) return;

    const prevArmed =
      prevArmedRef.current.roomId === room.id ? prevArmedRef.current.isArmed : null;

    if (prevArmed === false && isMyIceHeartArmed) {
      setIceHeartPulseNonce((n) => n + 1);
    }

    prevArmedRef.current = {
      roomId: room.id,
      isArmed: isMyIceHeartArmed,
    };
  }, [room.id, isOfficialRankedPlaying, myIceHeartStatus, isMyIceHeartArmed]);

  const toggleDeckColorMode = () => {
    setDeckColorMode((prev) => {
      const next: DeckColorMode = prev === '2color' ? '4color' : '2color';
      saveDeckColorMode(next);
      return next;
    });
  };

  const alivePlayerCount = useMemo(
    () => players.filter((p) => !p.is_eliminated && (p.chips > 0 || p.total_hand_bet > 0 || p.is_all_in)).length,
    [players],
  );
  const blind = getBlindInfoFromRoom(room, alivePlayerCount);
  const roles = getRoleSeats(players, room.dealer_seat);

  // Trigger Elimination Blind-Up or Final Turbo large center banner on live room state transitions
  useEffect(() => {
    const currSnap = extractBlindTransitionSnapshot(room);
    const prevSnap = prevBlindSnapRef.current;

    if (!prevSnap || prevSnap.roomId !== currSnap.roomId) {
      prevBlindSnapRef.current = currSnap;
      return;
    }

    const detected = detectBlindBannerTransition(prevSnap, currSnap);
    prevBlindSnapRef.current = currSnap;

    if (detected) {
      blindBannerNonceRef.current += 1;
      setActiveBlindBanner({
        ...detected,
        nonce: blindBannerNonceRef.current,
      });
    }
  }, [
    room.id,
    room.blind_level,
    room.previous_blind_level,
    room.blind_up_reason,
    room.blind_up_hand_number,
    room.final_turbo_triggered_at,
  ]);
  const isOnlineMode = room.game_mode === 'online';
  const effectiveTurnTimer = resolveRoomTurnTimerSeconds(room);
  const effectiveTurnTimerLabel = formatTurnTimerLabel(effectiveTurnTimer);
  const friendlyTurnTimerMeta =
    isOnlineMode && !room.is_ranked ? getFriendlyTurnTimerMeta(effectiveTurnTimer) : null;
  const isTimedOnlineRoom =
    isOnlineMode && effectiveTurnTimer !== null && effectiveTurnTimer > 0;
  const communityCards = room.community_cards ?? [];

  const myHoleRow = me ? holeCardsByPlayerId[me.id] : undefined;
  const myHoleCards = myHoleRow?.cards ?? [];

  // Staged online showdown choreography: runout -> revealing -> suspense -> settled
  const showdownSeq = useShowdownSequence({
    room,
    players,
    holeCardsByPlayerId,
    currentSettlement,
    serverClockOffsetMs,
    me,
  });

  // Showdown best-five highlight state (strictly gated on `showdownSeq.stage === 'settled'`)
  const showdownHighlight = useMemo(
    () =>
      isOnlineMode
        ? buildShowdownHighlightState(
            currentSettlement,
            selectedPotIndex,
            communityCards,
            showdownSeq.stage,
          )
        : {
            isActive: false,
            winnerIds: new Set<string>(),
            boardBestFive: new Set<string>(),
            bestFiveByPlayerId: new Map<string, Set<string>>(),
          },
    [isOnlineMode, currentSettlement, selectedPotIndex, communityCards, showdownSeq.stage],
  );

  const settlementHandNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of currentSettlement?.result_json.contenders ?? []) {
      if (c.playerId) map.set(c.playerId, c.handName);
      map.set(c.userId, c.handName);
    }
    return map;
  }, [currentSettlement]);

  const isPlayerHighlightedWinner = (player: Player): boolean => {
    if (!showdownHighlight.isActive) return false;
    return (
      showdownHighlight.winnerIds.has(player.id) ||
      (player.user_id !== null && showdownHighlight.winnerIds.has(player.user_id))
    );
  };

  const getSettlementHandName = (player: Player): string | undefined => {
    if (!isOnlineMode) return undefined;
    if (!showdownSeq.isPlayerHandBadgeVisible(player)) return undefined;
    const raw =
      settlementHandNameById.get(player.id) ??
      (player.user_id !== null ? settlementHandNameById.get(player.user_id) : undefined);
    return raw ? formatCompactHandName(raw) : undefined;
  };

  // Real-time live hand rank hint for my own cards (Flop ~ River, read-only evaluateHand)
  const liveMyHand = useMemo(() => {
    if (!isOnlineMode || !me || me.is_eliminated || me.is_folded) return null;
    if (myHoleCards.length !== 2) return null;
    if (communityCards.length < 3 || communityCards.length > 5) return null;

    try {
      return evaluateHand([...myHoleCards, ...communityCards]);
    } catch {
      return null;
    }
  }, [isOnlineMode, me, myHoleCards, communityCards]);

  // Online Mode ONLY: show remaining hands until AFK TKO when I am the sole active survivor
  // and at least one sitting-out opponent has not explicitly left yet (has_left = false)
  const soloForfeitHandsRemaining = useMemo(() => {
    if (!isOnlineMode || room.status !== 'playing' || !me) return null;
    if (me.is_eliminated || me.is_sitting_out || me.has_left) return null;

    const survivors = players.filter(
      (p) => !p.is_eliminated && (p.chips > 0 || p.total_hand_bet > 0 || p.is_all_in),
    );
    if (survivors.length < 2) return null;

    const others = survivors.filter((p) => p.id !== me.id);
    if (others.length === 0) return null;

    const allOthersSittingOut = others.every((p) => p.is_sitting_out || p.has_left);
    const hasAnyAfkNonLeftOpponent = others.some((p) => !p.has_left);

    if (!allOthersSittingOut || !hasAnyAfkNonLeftOpponent) return null;

    return Math.max(1, 3 - (room.solo_active_hands ?? 0));
  }, [isOnlineMode, room.status, room.solo_active_hands, me, players]);

  const currentTurnPlayer =
    room.current_turn_seat !== null
      ? players.find((p) => p.seat_index === room.current_turn_seat) ?? null
      : null;

  const isTimerActiveNow = Boolean(
    isOnlineMode &&
      room.status === 'playing' &&
      room.street !== 'showdown' &&
      room.current_turn_seat !== null &&
      room.turn_deadline_at &&
      (isTimedOnlineRoom || currentTurnPlayer?.is_sitting_out),
  );

  // Smooth 100ms countdown tick (strictly disabled in offline mode or untimed active turns)
  useEffect(() => {
    if (!isTimerActiveNow) return;
    setTimerTickNowMs(Date.now());
    const interval = window.setInterval(() => {
      setTimerTickNowMs(Date.now());
    }, 100);
    return () => window.clearInterval(interval);
  }, [isTimerActiveNow, room.turn_deadline_at, room.version]);

  const turnTimerMeta = useMemo<{
    state: TurnTimerState;
    remainingMs: number;
  }>(() => {
    if (!isTimerActiveNow || !room.turn_deadline_at) {
      return {
        state: {
          active: false,
          secondsLeft: 0,
          progressPercent: 0,
          isUrgentRed: false,
          isWarningYellow: false,
        },
        remainingMs: 0,
      };
    }

    const deadlineMs = new Date(room.turn_deadline_at).getTime();
    const estimatedServerNow = timerTickNowMs + serverClockOffsetMs;
    const remainingMs = deadlineMs - estimatedServerNow;
    const totalSeconds = currentTurnPlayer?.is_sitting_out
      ? 2
      : (effectiveTurnTimer ?? 25);
    const totalMs = Math.max(1000, totalSeconds * 1000);
    const secondsLeft = Math.max(0, Math.ceil(remainingMs / 1000));
    const progressPercent = Math.max(0, Math.min(100, (remainingMs / totalMs) * 100));

    return {
      state: {
        active: true,
        secondsLeft,
        progressPercent,
        isUrgentRed: secondsLeft <= 5,
        isWarningYellow: secondsLeft > 5 && secondsLeft <= 10,
      },
      remainingMs,
    };
  }, [
    isTimerActiveNow,
    room.turn_deadline_at,
    effectiveTurnTimer,
    timerTickNowMs,
    serverClockOffsetMs,
    currentTurnPlayer?.is_sitting_out,
  ]);

  const isMyActiveTurn = Boolean(
    me &&
      !me.is_eliminated &&
      !me.is_folded &&
      !me.is_all_in &&
      !me.is_sitting_out &&
      room.street !== 'showdown' &&
      room.current_turn_seat === me.seat_index,
  );

  // Play Web Audio warning beep on 5..1s ONLY on my active turn when global sound is ON
  useEffect(() => {
    if (!turnTimerMeta.state.active || !isMyActiveTurn || !soundEnabled) return;
    const sec = turnTimerMeta.state.secondsLeft;
    if (sec >= 1 && sec <= 5) {
      const beepKey = `${room.version}:${room.turn_deadline_at}:${sec}`;
      if (lastBeepKeyRef.current !== beepKey) {
        lastBeepKeyRef.current = beepKey;
        playTimerWarningBeep(sec);
      }
    }
  }, [
    turnTimerMeta.state.active,
    turnTimerMeta.state.secondsLeft,
    isMyActiveTurn,
    soundEnabled,
    room.version,
    room.turn_deadline_at,
  ]);

  // --------------------------------------------------------------------------
  // Unified Tactile Poker SFX Triggers (prevRef diff-only -> zero mount/reload spam)
  // --------------------------------------------------------------------------
  const prevHoleRef = useRef<{
    roomId: string;
    handNumber: number;
    count: number;
    sawHandAdvance: boolean;
  }>({
    roomId: room.id,
    handNumber: room.hand_number,
    count: myHoleCards.length,
    sawHandAdvance: false,
  });

  useEffect(() => {
    const prev = prevHoleRef.current;
    if (prev.roomId !== room.id) {
      prevHoleRef.current = {
        roomId: room.id,
        handNumber: room.hand_number,
        count: myHoleCards.length,
        sawHandAdvance: false,
      };
      return;
    }

    const handAdvanced = room.hand_number > prev.handNumber;
    const sawHandAdvance = prev.sawHandAdvance || handAdvanced;
    const isFreshPreflopOpening = room.street === 'preflop' && room.pot <= blind.sb + blind.bb;

    if (
      isOnlineMode &&
      me &&
      !me.is_eliminated &&
      myHoleCards.length === 2 &&
      (handAdvanced || (prev.count === 0 && (sawHandAdvance || isFreshPreflopOpening)))
    ) {
      playDealHoleCards();
    }

    prevHoleRef.current = {
      roomId: room.id,
      handNumber: room.hand_number,
      count: myHoleCards.length,
      sawHandAdvance,
    };
  }, [
    room.id,
    room.hand_number,
    room.street,
    room.pot,
    blind.sb,
    blind.bb,
    isOnlineMode,
    me?.is_eliminated,
    myHoleCards.length,
  ]);

  const prevBoardRef = useRef<{ roomId: string; handNumber: number; count: number }>({
    roomId: room.id,
    handNumber: room.hand_number,
    count: communityCards.length,
  });

  useEffect(() => {
    const prev = prevBoardRef.current;
    if (prev.roomId !== room.id || prev.handNumber !== room.hand_number) {
      prevBoardRef.current = {
        roomId: room.id,
        handNumber: room.hand_number,
        count: communityCards.length,
      };
      return;
    }

    if (isOnlineMode && communityCards.length > prev.count) {
      if (prev.count === 0 && communityCards.length === 3) {
        playDealCommunity('flop');
      } else if (prev.count === 3 && communityCards.length === 4) {
        playDealCommunity('turn');
      } else if (prev.count === 4 && communityCards.length === 5) {
        playDealCommunity('river');
      }
    }

    prevBoardRef.current = {
      roomId: room.id,
      handNumber: room.hand_number,
      count: communityCards.length,
    };
  }, [room.id, room.hand_number, isOnlineMode, communityCards.length]);

  const prevMyTurnRef = useRef<boolean>(isMyActiveTurn);
  useEffect(() => {
    if (!prevMyTurnRef.current && isMyActiveTurn) {
      playMyTurn();
    }
    prevMyTurnRef.current = isMyActiveTurn;
  }, [isMyActiveTurn]);

  const prevActionRef = useRef<{
    roomId: string;
    version: number;
    handNumber: number;
    pot: number;
    street: Room['street'];
    currentTurnSeat: number | null;
    lastActionText: string;
  }>({
    roomId: room.id,
    version: room.version,
    handNumber: room.hand_number,
    pot: room.pot,
    street: room.street,
    currentTurnSeat: room.current_turn_seat,
    lastActionText: room.last_action_text,
  });

  useEffect(() => {
    const prev = prevActionRef.current;
    if (prev.roomId !== room.id) {
      prevActionRef.current = {
        roomId: room.id,
        version: room.version,
        handNumber: room.hand_number,
        pot: room.pot,
        street: room.street,
        currentTurnSeat: room.current_turn_seat,
        lastActionText: room.last_action_text,
      };
      return;
    }

    if (room.version > prev.version) {
      if (room.hand_number === prev.handNumber) {
        const hasNewActionSignal =
          Boolean(room.last_action_text) &&
          (room.last_action_text !== prev.lastActionText ||
            room.pot !== prev.pot ||
            room.street !== prev.street ||
            room.current_turn_seat !== prev.currentTurnSeat);
        if (hasNewActionSignal) {
          playActionSoundByText(room.last_action_text);
        }
      } else if (
        !isOnlineMode &&
        room.hand_number > prev.handNumber &&
        (room.last_action_text.includes('획득') || room.last_action_text.includes('분배'))
      ) {
        // Offline chip board resolves a hand and immediately advances hand_number
        playPotWin();
      }
    }

    prevActionRef.current = {
      roomId: room.id,
      version: room.version,
      handNumber: room.hand_number,
      pot: room.pot,
      street: room.street,
      currentTurnSeat: room.current_turn_seat,
      lastActionText: room.last_action_text,
    };
  }, [
    room.id,
    room.version,
    room.hand_number,
    room.pot,
    room.street,
    room.current_turn_seat,
    room.last_action_text,
    isOnlineMode,
  ]);

  const prevSettlementKeyRef = useRef<string | null>(
    currentSettlement ? `${currentSettlement.room_id}:${currentSettlement.hand_number}` : null,
  );

  // Play pot-win sound strictly AFTER showdown sequence reaches 'settled' (no audio spoiler during reveal/suspense)
  useEffect(() => {
    if (!isOnlineMode || !currentSettlement) {
      prevSettlementKeyRef.current = null;
      return;
    }
    if (showdownSeq.stage !== 'settled') return;

    const nextKey = `${currentSettlement.room_id}:${currentSettlement.hand_number}`;
    if (nextKey !== prevSettlementKeyRef.current && me) {
      prevSettlementKeyRef.current = nextKey;
      const payouts = currentSettlement.result_json.payouts ?? {};
      const myPayout =
        (payouts[me.id] ?? 0) + (me.user_id && me.user_id !== me.id ? (payouts[me.user_id] ?? 0) : 0);
      if (myPayout > 0) {
        playPotWin();
      }
    }
  }, [currentSettlement, showdownSeq.stage, isOnlineMode, me?.id, me?.user_id]);

  // Trigger server-side handle_turn_timeout once 0.5s grace passes after deadline
  useEffect(() => {
    if (!turnTimerMeta.state.active) return;
    if (turnTimerMeta.remainingMs <= -500) {
      void onTriggerTurnTimeout();
    }
  }, [turnTimerMeta.state.active, turnTimerMeta.remainingMs, onTriggerTurnTimeout]);

  // Close online leave confirmation modal on ESC
  useEffect(() => {
    if (!isLeaveModalOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isBusy) {
        setIsLeaveModalOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isLeaveModalOpen, isBusy]);

  const isMeEliminatedSpectator = isPlayerSpectatingEliminated(me);
  const expectedForfeitRank = useMemo(() => computeExpectedForfeitRank(players), [players]);

  const confirmLeave = () => {
    if (isOnlineMode) {
      // Official Ranked: already eliminated spectator exits straight to lobby without forfeit modal
      if (room.is_ranked && isMeEliminatedSpectator) {
        void onLeaveRoom();
        return;
      }
      setIsLeaveModalOpen(true);
      return;
    }

    // Offline mode: 100% preserved Phase 1 leave flow
    if (
      window.confirm(
        '테이블에서 나가시겠습니까? 같은 브라우저에서 방 코드로 다시 돌아올 수 있습니다.',
      )
    ) {
      void onLeaveRoom();
    }
  };

  const executeOnlineLeave = async () => {
    if (isOnlineMode && room.is_ranked && !isMeEliminatedSpectator) {
      await onForfeitRankedMatch();
    } else {
      await onLeaveRoom();
    }
    setIsLeaveModalOpen(false);
  };

  const compactBlindText = blind.isMaxLevel
    ? `${blind.sb}/${blind.bb} · MAX`
    : `${blind.sb}/${blind.bb} · 다음 업 ${blind.handsRemaining}핸드`;
  const roomBadgeKind = getRoomBadgeKind(room.game_mode, room.is_ranked);
  const roomBadgeStyle =
    roomBadgeKind === 'ranked'
      ? 'bg-[#D4B982]/14 border border-[#D4B982]/35 text-[#D4B982]'
      : roomBadgeKind === 'friendly'
        ? 'bg-white/[0.06] border border-white/12 text-slate-200'
        : 'bg-emerald-500/14 border border-emerald-400/30 text-emerald-200';
  const fullBlindTooltip = blind.isMaxLevel
    ? `최고 블라인드 ${blind.sb}/${blind.bb} 유지`
    : `다음 블라인드(${blind.nextBlind?.sb}/${blind.nextBlind?.bb})까지 ${blind.handsRemaining}핸드 (${blind.handInLevel}/${blind.handsPerLevel})`;

  const getPlayerCardHighlight = (player: Player, cardCode: string): PlayingCardHighlight => {
    if (!showdownHighlight.isActive) return 'none';
    const winnerBestFive =
      showdownHighlight.bestFiveByPlayerId.get(player.id) ??
      (player.user_id !== null
        ? showdownHighlight.bestFiveByPlayerId.get(player.user_id)
        : undefined);
    if (winnerBestFive && winnerBestFive.has(cardCode)) {
      return 'winner';
    }
    return 'dimmed';
  };

  const getBoardCardHighlight = (cardCode: string): PlayingCardHighlight => {
    if (!showdownHighlight.isActive) return 'none';
    return showdownHighlight.boardBestFive.has(cardCode) ? 'winner' : 'dimmed';
  };

  // Auto-reveal hero cards once hero's showdown hand opens or settles so best-5 highlight is clear
  const isHeroShowdownRevealed =
    Boolean(me) &&
    (showdownHighlight.isActive ||
      (room.street === 'showdown' && me !== null && showdownSeq.isPlayerHandBadgeVisible(me)));
  const effectiveMyCardsHidden = isMyCardsHidden && !isHeroShowdownRevealed;

  // In online mode, Zone 2 displays OPPONENTS in a clockwise 6-Max Arch (my seat is pinned in Zone 3 Hero Dock!).
  // In offline mode (no Hero Dock), Zone 2 displays all seated players in a clean flat grid as in Phase 1.
  const clockwiseOpponents = useMemo(() => {
    if (!isOnlineMode || !me) return [];
    const sorted = [...players].sort((a, b) => a.seat_index - b.seat_index);
    const afterMe = sorted.filter((p) => p.seat_index > me.seat_index);
    const beforeMe = sorted.filter((p) => p.seat_index < me.seat_index);
    return [...afterMe, ...beforeMe];
  }, [isOnlineMode, me, players]);

  const onlineArchLayout = useMemo(() => {
    const opp = clockwiseOpponents;
    const count = opp.length;
    if (count === 0) return { topRow: [] as Player[], midFlanks: [] as Player[] };
    if (count === 1) return { topRow: [opp[0]], midFlanks: [] as Player[] };
    if (count === 2) return { topRow: [opp[0], opp[1]], midFlanks: [] as Player[] };
    if (count === 3) return { topRow: [opp[1]], midFlanks: [opp[0], opp[2]] };
    if (count === 4) return { topRow: [opp[1], opp[2]], midFlanks: [opp[0], opp[3]] };
    // 6-Max (5 opponents): Top 3 + Left Mid 1 + Right Mid 1
    return {
      topRow: opp.slice(1, count - 1),
      midFlanks: [opp[0], opp[count - 1]],
    };
  }, [clockwiseOpponents]);

  const offlinePlayers = players;
  const offlineUseThreeCols = offlinePlayers.length >= 5;
  const offlineGridColsClass =
    offlinePlayers.length === 1
      ? 'grid-cols-1 max-w-[230px] mx-auto w-full'
      : offlineUseThreeCols
        ? 'grid-cols-3'
        : 'grid-cols-2';

  const renderSeatCard = (
    p: Player,
    variant: 'normal' | 'slim',
    bubbleAnchor: { placement: 'below' | 'above'; align: 'left' | 'center' | 'right' } = {
      placement: 'below',
      align: 'center',
    },
  ) => {
    const isTurn = room.current_turn_seat === p.seat_index && room.street !== 'showdown';
    const isMe = me?.id === p.id;
    const seatBubble = activeChatBubbles
      ? findSeatBubbleForPlayer(p, activeChatBubbles)
      : null;
    const isRoomHost = !p.is_bot && p.user_id === room.host_user_id;
    const isDealer = roles.dealerSeat === p.seat_index && !p.is_eliminated;
    const isSb = roles.sbSeat === p.seat_index && !p.is_eliminated;
    const isBb = roles.bbSeat === p.seat_index && !p.is_eliminated;
    const isHighlightedWinnerSeat = isPlayerHighlightedWinner(p);
    const isRevealFocusedSeat =
      isOnlineMode &&
      showdownSeq.stage === 'revealing' &&
      showdownSeq.focusedRevealPlayerId === p.id;
    const isPendingShowdownContender =
      isOnlineMode &&
      room.street === 'showdown' &&
      showdownSeq.stage !== 'settled' &&
      showdownSeq.isShowdownContender(p);
    const isEliminatedVisually = p.is_eliminated && !isPendingShowdownContender;

    let cardStyle = 'bg-[#0b1f25]/85 border-white/[0.09]';
    if (isEliminatedVisually && !isHighlightedWinnerSeat) {
      cardStyle = 'bg-[#061317]/65 border-white/[0.05] opacity-45';
    } else if (isHighlightedWinnerSeat) {
      cardStyle = 'bg-emerald-950/85 border-[#D4B982]/80 shadow-[0_0_16px_rgba(212,185,130,0.22)]';
    } else if (isRevealFocusedSeat) {
      cardStyle = 'bg-[#102b30]/95 border-[#D4B982]/80 ring-1 ring-[#D4B982]/50 showdown-reveal-focus';
    } else if (isTurn) {
      cardStyle = 'bg-[#0d2e28]/95 border-emerald-400 active-turn-ring';
    } else if (p.is_folded) {
      cardStyle = 'bg-[#061317]/75 border-white/[0.06] opacity-55';
    } else if (p.is_all_in) {
      cardStyle = 'bg-[#1c231c]/90 border-[#D4B982]/55';
    } else if (isMe) {
      cardStyle = 'bg-[#0e262c]/95 border-emerald-400/35';
    }

    const holeRow = holeCardsByPlayerId[p.id];
    const showSeatHoleCards =
      isOnlineMode && (!isEliminatedVisually || holeRow?.is_revealed === true);
    const seatCardSize = variant === 'slim' ? 'xs' : 'sm';
    const showdownHandName = getSettlementHandName(p);
    const isRankedRoom = isOnlineMode && room.is_ranked;
    const showAiBadge = !isRankedRoom && p.is_bot;
    const showHostCrown = !isRankedRoom && isRoomHost;
    const canOpenSeatProfile =
      isOnlineMode && (isRankedRoom || (!p.is_bot && Boolean(p.user_id)));

    const playerPublicMeta: RoomPlayerPublicMeta | null =
      isRankedRoom && p.is_bot
        ? buildRankedBotPublicMeta(p)
        : isOnlineMode && !p.is_bot && p.user_id
          ? roomPlayerMetaByUserId[p.user_id] ?? null
          : null;

    const openPlayerPopover = () => {
      if (!canOpenSeatProfile) return;
      const fallbackMeta: RoomPlayerPublicMeta = playerPublicMeta ?? {
        user_id: p.user_id ?? p.id,
        nickname: p.nickname,
        lp: p.bot_lp ?? 1000,
        games_played: 0,
        first_place_count: 0,
        top3_count: 0,
        equipped_badge_id: null,
        equipped_badge_metadata: null,
        equipped_badge_unlocked_at: null,
      };
      setSelectedPopover({ meta: fallbackMeta, displayNickname: p.nickname });
    };
    const serverNowMs = Date.now() + serverClockOffsetMs;

    const statusBadge = isEliminatedVisually ? (
      <span className="font-bold text-slate-500">
        탈락{p.finish_rank ? `(${p.finish_rank}위)` : ''}
      </span>
    ) : isHighlightedWinnerSeat ? (
      <span className="font-black text-[#D4B982]">WIN</span>
    ) : isPendingShowdownContender ? (
      <span className="font-bold text-emerald-300">쇼다운</span>
    ) : isOnlineMode && p.has_left ? (
      <span className="font-bold px-1 py-0.2 rounded bg-rose-500/18 text-rose-300">이탈</span>
    ) : isOnlineMode && p.is_sitting_out ? (
      <span className="font-bold px-1 py-0.2 rounded bg-[#D4B982]/15 text-[#D4B982]">자리 비움</span>
    ) : isTurn && showAiBadge ? (
      <span className="inline-flex items-center gap-1 font-extrabold text-emerald-300 animate-pulse">
        <span>생각 중...</span>
      </span>
    ) : isTurn ? (
      <span className="inline-flex items-center gap-1 font-extrabold text-emerald-300">
        <span>차례</span>
        {turnTimerMeta.state.active && (
          <span
            className={`font-mono tabular-nums ${
              turnTimerMeta.state.isUrgentRed
                ? 'text-rose-400'
                : turnTimerMeta.state.isWarningYellow
                  ? 'text-[#D4B982]'
                  : 'text-emerald-200'
            }`}
          >
            {turnTimerMeta.state.secondsLeft}s
          </span>
        )}
      </span>
    ) : p.is_folded ? (
      <span className="font-semibold text-slate-500">폴드</span>
    ) : p.is_all_in ? (
      <span className="font-extrabold text-[#D4B982]">ALL-IN</span>
    ) : (
      <span className="text-slate-500">대기</span>
    );

    const holeCardPair = showSeatHoleCards ? (
      <div className="flex items-center gap-0.5 shrink-0">
        {(() => {
          const canReveal = showdownSeq.isPlayerCardsVisuallyRevealed(p, holeRow);
          const shouldFlip = showdownSeq.shouldAnimateCardFlip(p.id);
          if (canReveal && holeRow) {
            return holeRow.cards.map((code, idx) => (
              <PlayingCard
                key={`${p.id}-${room.hand_number}-${idx}-${code}`}
                code={code}
                variant="face"
                size={seatCardSize}
                deckColorMode={deckColorMode}
                highlight={getPlayerCardHighlight(p, code)}
                animate={shouldFlip ? 'flip' : 'none'}
                animationDelayMs={shouldFlip ? idx * 65 : 0}
              />
            ));
          }

          return (
            <>
              <PlayingCard
                variant="hidden"
                size={seatCardSize}
                highlight={showdownHighlight.isActive ? 'dimmed' : 'none'}
              />
              <PlayingCard
                variant="hidden"
                size={seatCardSize}
                highlight={showdownHighlight.isActive ? 'dimmed' : 'none'}
              />
            </>
          );
        })()}
      </div>
    ) : null;

    const timerBar =
      isTurn && turnTimerMeta.state.active && !showAiBadge ? (
        <div className="mt-1 h-1 w-full rounded-full bg-[#041014] overflow-hidden">
          <div
            className={`h-full rounded-full transition-[width] duration-100 ease-linear ${
              turnTimerMeta.state.isUrgentRed
                ? 'bg-rose-500'
                : turnTimerMeta.state.isWarningYellow
                  ? 'bg-[#D4B982]'
                  : 'bg-emerald-400'
            }`}
            style={{ width: `${turnTimerMeta.state.progressPercent}%` }}
          />
        </div>
      ) : null;

    if (variant === 'slim') {
      return (
        <div
          key={p.id}
          className={`relative rounded-xl border px-1.5 py-1.5 transition-all ${
            seatBubble ? 'z-20' : isRevealFocusedSeat ? 'z-10' : ''
          } ${cardStyle}`}
        >
          <SeatSpeechBubble
            bubble={seatBubble}
            placement={bubbleAnchor.placement}
            align={bubbleAnchor.align}
            isMine={isMe}
          />
          {/* Line 1: TierEmblem (Online Human & Ranked Seat, NO exact LP) + Name + Friendly AI Badge + Role Badges */}
          <div className="flex items-center justify-between gap-0.5">
            {canOpenSeatProfile ? (
              <button
                type="button"
                onClick={openPlayerPopover}
                className="flex items-center gap-1 min-w-0 text-left focus:outline-none active:opacity-80 touch-manipulation"
              >
                <TierEmblem lp={playerPublicMeta?.lp ?? p.bot_lp ?? 1000} size="xs" />
                <span className="text-[11px] font-bold text-slate-100 truncate">{p.nickname}</span>
                {showHostCrown && <Crown className="w-2.5 h-2.5 text-[#D4B982] shrink-0" />}
              </button>
            ) : (
              <div className="flex items-center gap-0.5 min-w-0">
                <span className="text-[11px] font-bold text-slate-100 truncate">{p.nickname}</span>
                {showAiBadge && (
                  <span className="px-1 rounded bg-white/[0.08] border border-white/15 text-slate-300 text-[8px] font-extrabold shrink-0">
                    AI
                  </span>
                )}
                {showHostCrown && <Crown className="w-2.5 h-2.5 text-[#D4B982] shrink-0" />}
              </div>
            )}
            <div className="flex items-center gap-0.5 shrink-0">
              {isDealer && (
                <span className="w-4 h-4 rounded-full bg-[#D4B982] text-[#061317] text-[8.5px] font-black flex items-center justify-center shadow-sm">
                  D
                </span>
              )}
              {isSb && (
                <span className="px-1 h-4 rounded-md bg-white/[0.08] border border-white/18 text-slate-200 text-[8px] font-bold flex items-center justify-center">
                  SB
                </span>
              )}
              {isBb && (
                <span className="px-1 h-4 rounded-md bg-[#D4B982]/18 border border-[#D4B982]/45 text-[#f0ddb4] text-[8px] font-bold flex items-center justify-center">
                  BB
                </span>
              )}
            </div>
          </div>

          {/* Optional Compressed 1-Line Equipped Badge Pill (Humans & Ranked Seats identically) */}
          {canOpenSeatProfile && playerPublicMeta?.equipped_badge_id && (
            <button
              type="button"
              onClick={openPlayerPopover}
              className="mt-0.5 max-w-full flex items-center focus:outline-none active:opacity-80 touch-manipulation"
            >
              <BadgeMiniPill
                badgeId={playerPublicMeta.equipped_badge_id}
                metadata={playerPublicMeta.equipped_badge_metadata}
                size="xs"
                nowMs={serverNowMs}
              />
            </button>
          )}

          {/* Line 2: Chips & Bet (Left) + Crisp xs Hole Cards (Right) */}
          <div className="mt-1 flex items-center justify-between gap-1">
            <div className="min-w-0 tabular-nums">
              <div className="text-xs font-mono font-extrabold text-slate-50 leading-tight truncate">
                {p.chips.toLocaleString()}
              </div>
              {!p.is_eliminated && p.current_bet > 0 && (
                <div className="text-[10px] font-mono font-bold text-emerald-300 leading-tight">
                  +{p.current_bet.toLocaleString()}
                </div>
              )}
            </div>
            {holeCardPair}
          </div>

          {/* Line 3: Full-Width Status / Showdown Mini Hand-Rank Badge */}
          <div className="mt-1 flex items-center justify-between gap-1 text-[10px] leading-none">
            <div className="truncate">{statusBadge}</div>
            {showdownHandName && (
              <span
                className={`px-1 py-0.5 rounded border text-[8.5px] font-extrabold leading-none truncate max-w-[78%] ${
                  isHighlightedWinnerSeat
                    ? 'bg-[#D4B982]/18 border-[#D4B982]/55 text-[#f3e5c5]'
                    : 'bg-[#061317]/85 border-emerald-400/35 text-emerald-200'
                }`}
              >
                {showdownHandName}
              </span>
            )}
          </div>

          {timerBar}
        </div>
      );
    }

    return (
      <div
        key={p.id}
        className={`relative rounded-xl border px-2 py-1.5 transition-all ${
          seatBubble ? 'z-20' : isRevealFocusedSeat ? 'z-10' : ''
        } ${cardStyle}`}
      >
        <SeatSpeechBubble
          bubble={seatBubble}
          placement={bubbleAnchor.placement}
          align={bubbleAnchor.align}
          isMine={isMe}
        />
        {/* Line 1: TierEmblem (Online Human & Ranked Seat, NO exact LP) + Name + Friendly AI Badge + Role Badges */}
        <div className="flex items-center justify-between gap-1">
          {canOpenSeatProfile ? (
            <button
              type="button"
              onClick={openPlayerPopover}
              className="flex items-center gap-1 min-w-0 text-left focus:outline-none active:opacity-80 touch-manipulation"
            >
              <TierEmblem lp={playerPublicMeta?.lp ?? p.bot_lp ?? 1000} size="xs" />
              <span className="text-[11px] sm:text-xs font-bold text-slate-100 truncate">
                {p.nickname}
              </span>
              {showHostCrown && <Crown className="w-2.5 h-2.5 text-[#D4B982] shrink-0" />}
              {isMe && (
                <span className="text-[9px] font-bold px-1 rounded bg-emerald-500/18 text-emerald-200 shrink-0">
                  나
                </span>
              )}
            </button>
          ) : (
            <div className="flex items-center gap-0.5 min-w-0">
              <span className="text-[11px] sm:text-xs font-bold text-slate-100 truncate">
                {p.nickname}
              </span>
              {showAiBadge && (
                <span className="px-1 rounded bg-white/[0.08] border border-white/15 text-slate-300 text-[8px] font-extrabold shrink-0">
                  AI
                </span>
              )}
              {showHostCrown && <Crown className="w-2.5 h-2.5 text-[#D4B982] shrink-0" />}
              {isMe && (
                <span className="text-[9px] font-bold px-1 rounded bg-emerald-500/18 text-emerald-200 shrink-0">
                  나
                </span>
              )}
            </div>
          )}

          <div className="flex items-center gap-0.5 shrink-0">
            {isDealer && (
              <span className="w-4 h-4 rounded-full bg-[#D4B982] text-[#061317] text-[9px] font-black flex items-center justify-center shadow-sm">
                D
              </span>
            )}
            {isSb && (
              <span className="px-1 h-4 rounded-md bg-white/[0.08] border border-white/18 text-slate-200 text-[8px] font-bold flex items-center justify-center">
                SB
              </span>
            )}
            {isBb && (
              <span className="px-1 h-4 rounded-md bg-[#D4B982]/18 border border-[#D4B982]/45 text-[#f0ddb4] text-[8px] font-bold flex items-center justify-center">
                BB
              </span>
            )}
          </div>
        </div>

        {/* Optional Compressed 1-Line Equipped Badge Pill (Humans & Ranked Seats identically) */}
        {canOpenSeatProfile && playerPublicMeta?.equipped_badge_id && (
          <button
            type="button"
            onClick={openPlayerPopover}
            className="mt-0.5 max-w-full flex items-center focus:outline-none active:opacity-80 touch-manipulation"
          >
            <BadgeMiniPill
              badgeId={playerPublicMeta.equipped_badge_id}
              metadata={playerPublicMeta.equipped_badge_metadata}
              size="xs"
              nowMs={serverNowMs}
            />
          </button>
        )}

        {/* Line 2: Chips/Status + Compact Hole Cards (Online ONLY) */}
        <div className="mt-1 flex items-center justify-between gap-1">
          <div className="min-w-0 tabular-nums">
            <div className="text-xs sm:text-sm font-mono font-extrabold text-slate-50 leading-tight">
              {p.chips.toLocaleString()}
            </div>
            <div className="flex items-center gap-1 mt-0.5 text-[10px] leading-none">
              {statusBadge}
              {!p.is_eliminated && p.current_bet > 0 && (
                <span className="font-mono font-bold text-emerald-300">
                  +{p.current_bet.toLocaleString()}
                </span>
              )}
            </div>
          </div>

          {holeCardPair}
        </div>

        {/* Line 3 (Showdown ONLY): Mini Hand-Rank Badge */}
        {showdownHandName && (
          <div className="mt-1 pt-0.5 border-t border-white/[0.08] flex justify-end">
            <span
              className={`px-1.5 py-0.5 rounded-md border text-[9.5px] font-extrabold leading-none truncate max-w-full ${
                isHighlightedWinnerSeat
                  ? 'bg-[#D4B982]/18 border-[#D4B982]/55 text-[#f3e5c5]'
                  : 'bg-[#061317]/85 border-emerald-400/35 text-emerald-200'
              }`}
            >
              {showdownHandName}
            </span>
          </div>
        )}

        {timerBar}
      </div>
    );
  };

  // Pinned Hero Dock (Zone 3 — Online Mode ONLY)
  const renderPinnedHeroDock = () => {
    if (!isOnlineMode || !me) return null;

    const isMyTurn = room.current_turn_seat === me.seat_index && room.street !== 'showdown';
    const isDealer = roles.dealerSeat === me.seat_index && !me.is_eliminated;
    const isSb = roles.sbSeat === me.seat_index && !me.is_eliminated;
    const isBb = roles.bbSeat === me.seat_index && !me.is_eliminated;
    const isMyWin = isPlayerHighlightedWinner(me);

    const isHeroPendingShowdown =
      isOnlineMode &&
      room.street === 'showdown' &&
      showdownSeq.stage !== 'settled' &&
      showdownSeq.isShowdownContender(me);
    const isHeroEliminatedVisually = me.is_eliminated && !isHeroPendingShowdown;

    const myShowdownHandName = getSettlementHandName(me);
    const displayHandName = myShowdownHandName
      ? myShowdownHandName
      : !effectiveMyCardsHidden && liveMyHand?.name
        ? formatCompactHandName(liveMyHand.name)
        : null;

    const hasHoleCards = myHoleCards.length === 2;
    const myPublicMeta = me.user_id ? roomPlayerMetaByUserId[me.user_id] ?? null : null;
    const heroBubble = activeChatBubbles
      ? findSeatBubbleForPlayer(me, activeChatBubbles)
      : null;
    const heroServerNowMs = Date.now() + serverClockOffsetMs;
    const openMyPopover = () => {
      if (!me.user_id) return;
      setSelectedPopover({
        meta: myPublicMeta ?? {
          user_id: me.user_id,
          nickname: me.nickname,
          lp: 1000,
          games_played: 0,
          first_place_count: 0,
          top3_count: 0,
          equipped_badge_id: null,
          equipped_badge_metadata: null,
          equipped_badge_unlocked_at: null,
        },
        displayNickname: me.nickname,
      });
    };

    return (
      <div
        className={`rounded-2xl border px-2.5 py-1.5 flex items-center justify-between gap-2.5 shadow-[0_8px_20px_rgba(0,0,0,0.38)] transition-all ${
          isMyWin
            ? 'bg-emerald-950/85 border-[#D4B982]/75'
            : isMyTurn
              ? 'bg-[#0c2c26]/95 border-emerald-400/80 shadow-[0_0_20px_rgba(16,185,129,0.2)]'
              : 'arena-panel'
        }`}
      >
        {/* Left: Pinned Hero Hole Cards (tap to toggle privacy Peek) */}
        <button
          type="button"
          onClick={() => {
            if (hasHoleCards && !showdownHighlight.isActive) {
              setIsMyCardsHidden((prev) => !prev);
            }
          }}
          disabled={!hasHoleCards || showdownHighlight.isActive}
          className="flex items-center gap-1.5 shrink-0 focus:outline-none active:scale-[0.98] transition touch-manipulation"
          title={effectiveMyCardsHidden ? '탭하여 카드 보기' : '탭하여 카드 가리기'}
        >
          {hasHoleCards ? (
            myHoleCards.map((code, idx) => (
              <PlayingCard
                key={`hero-${room.hand_number}-${idx}-${effectiveMyCardsHidden ? 'hidden' : code}`}
                code={code}
                variant={effectiveMyCardsHidden ? 'hidden' : 'face'}
                size="lg"
                deckColorMode={deckColorMode}
                highlight={
                  effectiveMyCardsHidden ? 'none' : getPlayerCardHighlight(me, code)
                }
                animate={effectiveMyCardsHidden ? 'none' : 'deal'}
                animationDelayMs={idx * 65}
              />
            ))
          ) : (
            <>
              <PlayingCard variant="hidden" size="lg" />
              <PlayingCard variant="hidden" size="lg" />
            </>
          )}
        </button>

        {/* Right: My Name/Roles, Chips, Bet, Live Hand Rank & Privacy Peek */}
        <div className="relative flex-1 min-w-0 flex flex-col justify-between gap-1">
          <SeatSpeechBubble
            bubble={heroBubble}
            placement="above"
            align="left"
            isMine
            className="mb-1"
          />
          {/* Top line: TierEmblem + Identity + Role Chips + Chips (NO exact LP!) */}
          <div className="flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-1 min-w-0">
              <button
                type="button"
                onClick={openMyPopover}
                className="flex items-center gap-1 min-w-0 text-left focus:outline-none active:opacity-80 touch-manipulation"
              >
                <TierEmblem lp={myPublicMeta?.lp ?? 1000} size="xs" />
                <span className="text-xs font-extrabold text-slate-100 truncate">
                  {me.nickname}
                </span>
              </button>
              <span className="text-[9px] font-bold px-1 py-0.5 rounded bg-emerald-500/18 text-emerald-200 shrink-0">
                나
              </span>
              {isDealer && (
                <span className="w-4 h-4 rounded-full bg-[#D4B982] text-[#061317] text-[9px] font-black flex items-center justify-center shrink-0">
                  D
                </span>
              )}
              {isSb && (
                <span className="px-1 h-4 rounded-md bg-white/[0.08] border border-white/18 text-slate-200 text-[9px] font-bold flex items-center justify-center shrink-0">
                  SB
                </span>
              )}
              {isBb && (
                <span className="px-1 h-4 rounded-md bg-[#D4B982]/18 border border-[#D4B982]/45 text-[#f0ddb4] text-[9px] font-bold flex items-center justify-center shrink-0">
                  BB
                </span>
              )}
            </div>

            <div className="flex items-baseline gap-1 shrink-0 tabular-nums">
              <span className="text-sm sm:text-base font-mono font-extrabold text-slate-50">
                {me.chips.toLocaleString()}
              </span>
              {me.current_bet > 0 && (
                <span className="text-[10px] font-mono font-bold text-emerald-300">
                  (+{me.current_bet.toLocaleString()})
                </span>
              )}
            </div>
          </div>

          {/* Optional My Equipped Badge Pill + Personal Official-Ranked '❄️ 저격 장전' HUD Pill */}
          <div className="flex items-center justify-between gap-1.5 min-w-0 empty:hidden">
            {myPublicMeta?.equipped_badge_id && (
              <button
                type="button"
                onClick={openMyPopover}
                className="min-w-0 max-w-full flex items-center focus:outline-none active:opacity-80 touch-manipulation"
              >
                <BadgeMiniPill
                  badgeId={myPublicMeta.equipped_badge_id}
                  metadata={myPublicMeta.equipped_badge_metadata}
                  size="xs"
                  nowMs={heroServerNowMs}
                />
              </button>
            )}
            {isOfficialRankedPlaying && (
              <IceHeartArmedPill
                isArmed={isMyIceHeartArmed}
                snipeCount={myIceHeartSnipeCount}
                pulseNonce={iceHeartPulseNonce}
                className="ml-auto"
              />
            )}
          </div>

          {/* Bottom line: Live Hand Rank / Status + Privacy Peek Button */}
          <div className="flex items-center justify-between gap-1.5">
            <div className="min-w-0">
              {isHeroEliminatedVisually ? (
                <span className="text-[11px] font-bold text-slate-400">
                  탈락 {me.finish_rank ? `(${me.finish_rank}위)` : ''}
                </span>
              ) : me.is_sitting_out ? (
                <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[#D4B982]/16 border border-[#D4B982]/40 text-[10px] font-extrabold text-[#D4B982]">
                  자리 비움
                </span>
              ) : effectiveMyCardsHidden ? (
                <span className="text-[11px] font-medium text-slate-400 truncate block">
                  가려짐 · 탭하여 확인
                </span>
              ) : me.is_folded ? (
                <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-white/[0.05] border border-white/10 text-[10px] font-bold text-slate-400">
                  폴드
                </span>
              ) : displayHandName ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#D4B982]/14 border border-[#D4B982]/38 text-[11px] font-extrabold text-[#f3e5c5] max-w-full truncate">
                  <Sparkles className="w-3 h-3 text-[#D4B982] shrink-0" />
                  <span className="truncate">{displayHandName}</span>
                </span>
              ) : me.is_all_in ? (
                <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[#D4B982]/18 border border-[#D4B982]/45 text-[10px] font-extrabold text-[#f3e5c5]">
                  ALL-IN
                </span>
              ) : (
                <span className="text-[11px] text-slate-400">
                  {communityCards.length === 0 ? '프리플랍' : '베팅 중'}
                </span>
              )}
            </div>

            {hasHoleCards && !showdownHighlight.isActive && (
              <button
                type="button"
                onClick={() => setIsMyCardsHidden((prev) => !prev)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/12 text-[10px] font-semibold text-slate-200 active:scale-95 transition touch-manipulation shrink-0"
              >
                {effectiveMyCardsHidden ? (
                  <>
                    <Eye className="w-3 h-3 text-emerald-400" />
                    보기
                  </>
                ) : (
                  <>
                    <EyeOff className="w-3 h-3 text-slate-400" />
                    가리기
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="h-screen-dynamic arena-ingame-backdrop relative isolate overflow-hidden flex flex-col w-full">
      <div className="h-full relative z-10 flex flex-col w-full max-w-md md:max-w-xl mx-auto bg-transparent">
      {/* =================================================================== */}
      {/* ZONE 1: Slim Translucent Deep Teal Top HUD (matches Phase 1 Lobby)  */}
      {/* =================================================================== */}
      <header className="shrink-0 z-20 overflow-visible bg-[#061317]/88 backdrop-blur-md border-b border-white/[0.08] px-2.5 pt-2 pb-1.5 space-y-1">
        <div className="flex items-center justify-between gap-1.5">
          {/* Compact Blind & Remaining-Hands Counter + Unified Mode Tag */}
          <div
            title={fullBlindTooltip}
            className={`flex items-center gap-1.5 px-2 py-1 rounded-lg border text-[10px] sm:text-[11px] font-semibold shrink-0 ${
              blind.isFinalTurbo
                ? 'bg-[#D4B982]/14 border-[#D4B982]/45 text-[#f3e5c5]'
                : 'bg-white/[0.04] border-white/10 text-slate-200'
            }`}
          >
            <span className="whitespace-nowrap shrink-0 tabular-nums">
              <span className="hidden sm:inline text-slate-400">블라인드 </span>
              {compactBlindText}
            </span>
            <span
              className={`${
                isOnlineMode ? 'hidden sm:inline-block' : 'inline-block'
              } text-[9px] font-extrabold px-1.5 py-0.2 rounded-md whitespace-nowrap shrink-0 ${roomBadgeStyle}`}
            >
              {MODE_LABELS[roomBadgeKind]}
            </span>
            {isTimedOnlineRoom && effectiveTurnTimerLabel && (
              <span
                title={
                  friendlyTurnTimerMeta
                    ? `턴 제한 시간 ${friendlyTurnTimerMeta.label}`
                    : `턴 제한 시간 ${effectiveTurnTimer}초`
                }
                className="hidden sm:inline-flex items-center gap-0.5 text-[9.5px] font-bold px-1.5 py-0.2 rounded-md bg-white/[0.05] border border-white/10 text-slate-200 whitespace-nowrap shrink-0"
              >
                <Timer className="w-2.5 h-2.5 text-[#D4B982] shrink-0" />
                <span>{effectiveTurnTimerLabel}</span>
              </span>
            )}
          </div>

          {/* Right Utility Controls */}
          <div className="flex items-center gap-1 shrink-0 overflow-visible">
            <button
              type="button"
              onClick={() => setIsRankingsOpen(true)}
              title="텍사스 홀덤 족보집 보기"
              className="inline-flex items-center gap-0.5 px-1.5 py-1 rounded-lg bg-white/[0.04] hover:bg-white/[0.09] border border-white/10 text-[10px] font-bold text-slate-200 active:scale-95 touch-manipulation transition"
            >
              <BookOpen className="w-3 h-3 text-[#D4B982] shrink-0" />
              <span>족보</span>
            </button>
            {isOnlineMode && (
              <button
                type="button"
                onClick={toggleDeckColorMode}
                title="2색 / 4색 덱 전환"
                className={`inline-flex items-center gap-0.5 px-1.5 py-1 rounded-lg border text-[10px] font-bold active:scale-95 transition ${
                  deckColorMode === '4color'
                    ? 'bg-emerald-500/14 border-emerald-400/35 text-emerald-200'
                    : 'bg-white/[0.04] border-white/10 text-slate-300'
                }`}
              >
                <Palette className="w-3 h-3 shrink-0" />
                <span>{deckColorMode === '4color' ? '4색' : '2색'}</span>
              </button>
            )}
            {chatHeaderButton}
            <SoundToggleButton variant="icon" />
            <button
              type="button"
              onClick={() => void onRefresh()}
              title="동기화 새로고침"
              className="p-1.5 rounded-lg bg-white/[0.04] hover:bg-white/[0.09] border border-white/10 text-slate-300 active:scale-95 transition"
            >
              {isRealtimeConnected ? (
                <Wifi className="w-3 h-3 text-emerald-400" />
              ) : (
                <WifiOff className="w-3 h-3 text-[#D4B982]" />
              )}
            </button>
            <button
              type="button"
              onClick={confirmLeave}
              title="나가기"
              className="p-1.5 rounded-lg bg-white/[0.04] hover:bg-white/[0.09] border border-white/10 text-slate-400 hover:text-slate-100 active:scale-95 transition"
            >
              <LogOut className="w-3 h-3" />
            </button>
          </div>
        </div>

        {/* Mobile-only compact top info strip: Turn Timer Setting + Mode Tag */}
        {isOnlineMode && (
          <div className="sm:hidden flex items-center justify-between gap-2">
            {isTimedOnlineRoom && effectiveTurnTimerLabel ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/[0.04] border border-white/10 text-[10px] font-bold text-slate-200 whitespace-nowrap shrink-0">
                <Timer className="w-3 h-3 text-[#D4B982] shrink-0" />
                <span>
                  {effectiveTurnTimerLabel}
                  {friendlyTurnTimerMeta ? ` · ${friendlyTurnTimerMeta.tag}` : ''}
                </span>
              </span>
            ) : (
              <span />
            )}
            <span
              className={`text-[9.5px] font-extrabold px-2 py-0.5 rounded-md whitespace-nowrap shrink-0 ${roomBadgeStyle}`}
            >
              {MODE_LABELS[roomBadgeKind]}
            </span>
          </div>
        )}
      </header>

      {/* =================================================================== */}
      {/* ZONE 2: Broadcast 3-Layer Oval Poker Table + Seats + Community      */}
      {/* =================================================================== */}
      <main className="relative z-10 flex-1 min-h-0 flex flex-col px-2 sm:px-3 py-1.5 [@media(max-height:700px)]:py-1 gap-1.5 [@media(max-height:700px)]:gap-1 bg-transparent">
        {/* Online Mode ONLY: Sole active survivor AFK TKO countdown strip */}
        {isOnlineMode && soloForfeitHandsRemaining !== null && (
          <div className="shrink-0 rounded-xl bg-[#D4B982]/14 border border-[#D4B982]/35 px-2.5 py-1 text-[11px] font-bold text-[#f3e5c5] flex items-center justify-center gap-1.5 text-center">
            <Trophy className="w-3.5 h-3.5 text-[#D4B982] shrink-0" />
            <span className="truncate">
              상대 전원 자리비움 · {soloForfeitHandsRemaining}핸드 내 미복귀 시 기권승 종료
            </span>
          </div>
        )}

        {error && (
          <div className="shrink-0 rounded-xl bg-rose-950/80 border border-rose-500/35 px-2.5 py-1.5 text-[11px] text-rose-200 flex items-center justify-between gap-2">
            <span className="truncate">{error}</span>
            <button
              type="button"
              onClick={() => void onRefresh()}
              className="shrink-0 p-1 rounded bg-rose-900/60"
            >
              <RefreshCw className="w-3 h-3" />
            </button>
          </div>
        )}

        {/* 3-Layer Physical Broadcast Poker Table Stage */}
        <div className="relative flex-1 min-h-0 flex flex-col justify-between bg-transparent">
          {/* Layer 1 (Outer Oval Rail) -> Layer 2 (Center Felt Spotlight) -> Layer 3 (Inner Betting Line) */}
          <div
            aria-hidden="true"
            data-testid="poker-table-rail"
            className="pointer-events-none select-none absolute inset-x-0 top-[20px] sm:top-[26px] bottom-0 z-0 rounded-[38px] sm:rounded-[60px] p-[7px] sm:p-[11px] poker-table-rail"
          >
            <div
              data-testid="poker-table-felt"
              className="relative w-full h-full rounded-[31px] sm:rounded-[49px] poker-table-felt overflow-hidden"
            >
              <div
                data-testid="poker-table-betline"
                className="pointer-events-none select-none absolute inset-[10px] sm:inset-[17px] rounded-[21px] sm:rounded-[34px] poker-table-betline"
              />
            </div>
          </div>

          {/* Floating Final Turbo Pill */}
          {blind.isFinalTurbo && (
            <div
              aria-label="파이널 터보 모드 활성화"
              className="pointer-events-none select-none absolute top-1 left-0.5 z-[15] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#0c2126]/95 border border-[#D4B982]/55 text-[10px] font-extrabold text-[#f3e5c5] shadow-md shadow-black/55 backdrop-blur-sm whitespace-nowrap"
            >
              <span>🔥 파이널 터보 · 5핸드 업</span>
            </div>
          )}

          {/* Opponent Seats Area: Perched cleanly around the Oval Table Rail */}
          <div className="relative z-10 min-h-0 flex-1 overflow-y-auto overscroll-contain flex flex-col justify-start pt-0.5 [@media(max-height:700px)]:pt-0 bg-transparent">
          {isOnlineMode && me ? (
            <div className="space-y-1.5 [@media(max-height:700px)]:space-y-1 sm:space-y-2.5">
              {/* Top Arch Row (1 / 2 / 3 seats symmetrically centered along top rail curve) */}
              {onlineArchLayout.topRow.length > 0 && (
                <div
                  className={
                    onlineArchLayout.topRow.length === 1
                      ? 'grid grid-cols-1 max-w-[220px] mx-auto w-full'
                      : onlineArchLayout.topRow.length === 2
                        ? 'grid grid-cols-2 gap-2.5 sm:gap-5 px-1'
                        : 'grid grid-cols-3 gap-1.5 sm:gap-2.5'
                  }
                >
                  {onlineArchLayout.topRow.map((p, idx) => {
                    const rowLen = onlineArchLayout.topRow.length;
                    const align: 'left' | 'center' | 'right' =
                      rowLen === 1
                        ? 'center'
                        : idx === 0
                          ? 'left'
                          : idx === rowLen - 1
                            ? 'right'
                            : 'center';
                    return renderSeatCard(
                      p,
                      rowLen >= 3 ? 'slim' : 'normal',
                      { placement: 'below', align },
                    );
                  })}
                </div>
              )}

              {/* Middle Left & Right Flank Row (perched along side rails above inner betting zone) */}
              {onlineArchLayout.midFlanks.length > 0 && (
                <div className="grid grid-cols-2 gap-4 sm:gap-10">
                  {onlineArchLayout.midFlanks.map((p, idx) =>
                    renderSeatCard(p, 'normal', {
                      placement: 'above',
                      align: idx === 0 ? 'left' : 'right',
                    }),
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className={`grid gap-1.5 pt-2 px-3 sm:px-6 ${offlineGridColsClass}`}>
              {offlinePlayers.map((p) =>
                renderSeatCard(p, offlineUseThreeCols ? 'slim' : 'normal'),
              )}
            </div>
          )}
          </div>

          {/* Center Pot & Community Cards Showcase (Resting directly on Illuminated Center Felt inside Betting Line) */}
          <section className="relative z-10 shrink-0 bg-transparent px-6 sm:px-10 pt-1.5 [@media(max-height:700px)]:pt-0.5 pb-[24px] [@media(max-height:700px)]:pb-[20px] sm:pb-[36px]">
            {/* Top Strip: Street + Action Ticker + POT Amount */}
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="text-[10px] font-extrabold uppercase tracking-wider px-1.5 py-0.5 rounded-md bg-[#06181C]/80 text-emerald-200 border border-emerald-400/35 shrink-0">
                    {STREET_LABELS[room.street]}
                  </span>
                  <span className="text-[10px] text-slate-300/85 font-mono shrink-0">
                    #{room.hand_number}
                  </span>
                  {roles.isHeadsUp && (
                    <span className="text-[9px] font-bold px-1.5 py-0.5 rounded-md bg-[#06181C]/70 border border-white/12 text-slate-200 shrink-0">
                      헤즈업
                    </span>
                  )}
                  {isTimedOnlineRoom && effectiveTurnTimerLabel && (
                    <span className="inline-flex items-center gap-0.5 text-[9px] font-bold px-1.5 py-0.5 rounded-md bg-[#06181C]/75 border border-white/10 text-slate-200 shrink-0">
                      <Timer className="w-2.5 h-2.5 text-[#D4B982]" />
                      {effectiveTurnTimerLabel}
                    </span>
                  )}
                  {isOnlineMode && showdownHighlight.isActive && (
                    <span className="text-[9.5px] font-bold text-[#D4B982] truncate">
                      베스트 5장
                    </span>
                  )}
                </div>
                <div className="text-[10.5px] text-slate-200/90 mt-0.5 truncate drop-shadow-[0_1px_2px_rgba(0,0,0,0.6)]">
                  {isOnlineMode && room.street === 'showdown' && showdownSeq.stage !== 'settled'
                    ? showdownSeq.stage === 'runout'
                      ? `올인 런아웃 진행 중 (${communityCards.length}/5)`
                      : showdownSeq.stage === 'suspense'
                        ? '승자 판정 중...'
                        : '쇼다운 패 공개 중...'
                    : room.last_action_text || '베팅 진행 중'}
                </div>
              </div>

              <div className="text-right shrink-0 tabular-nums">
                <div className="text-[9px] font-bold uppercase tracking-[0.12em] text-emerald-300/85 leading-none">
                  POT
                </div>
                <div className="text-xl sm:text-2xl font-mono font-black text-[#D4B982] leading-tight drop-shadow-[0_1px_6px_rgba(0,0,0,0.65)]">
                  {room.pot.toLocaleString()}
                </div>
              </div>
            </div>

            {/* 5 Community Cards Row (Online Mode ONLY — v4 Broadcast High-Contrast Cards) */}
            {isOnlineMode && (
              <div className="mt-2 pt-0.5 flex items-center justify-center gap-1.5">
                {Array.from({ length: 5 }, (_, idx) => {
                  const cardCode = communityCards[idx];
                  if (!cardCode) {
                    return <PlayingCard key={`empty-slot-${idx}`} variant="empty" size="md" />;
                  }
                  return (
                    <PlayingCard
                      key={`board-${room.hand_number}-${idx}-${cardCode}`}
                      code={cardCode}
                      variant="face"
                      size="md"
                      deckColorMode={deckColorMode}
                      highlight={getBoardCardHighlight(cardCode)}
                      animate="flip"
                      animationDelayMs={idx < 3 ? idx * 85 : 0}
                    />
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </main>

      {/* =================================================================== */}
      {/* ZONE 3: Pinned Hero Dock + Betting/Showdown Controls + Safe-Zone    */}
      {/* =================================================================== */}
      <footer className="shrink-0 z-20 bg-[#061317]/92 backdrop-blur-md border-t border-white/[0.08] px-2.5 pt-1.5 pb-[var(--safe-bottom-netlify)] md:pb-3.5 space-y-1.5">
        {/* Pinned Hero Hole Cards + Live Rank + Chips (Online Mode ONLY) */}
        {renderPinnedHeroDock()}

        {/* Betting or Showdown Controls */}
        {room.street === 'showdown' ? (
          isOnlineMode ? (
            <OnlineShowdownPanel
              room={room}
              players={players}
              settlement={currentSettlement}
              showdownStage={showdownSeq.stage}
              settledEnteredAtMs={showdownSeq.settledEnteredAtMs}
              revealedCount={showdownSeq.revealedCount}
              totalContenders={showdownSeq.totalContenders}
              selectedPotIndex={selectedPotIndex}
              onSelectPotIndex={setSelectedPotIndex}
              isHost={isHost}
              isBusy={isBusy}
              isSettling={isSettlingOnline}
              onStartNextHand={onStartNextHand}
              onAutoStartNextHand={onAutoStartNextHand}
            />
          ) : (
            <ShowdownPanel
              room={room}
              players={players}
              isHost={isHost}
              isBusy={isBusy}
              onResolveShowdown={onResolveShowdown}
            />
          )
        ) : (
          <ActionPanel
            room={room}
            me={me}
            currentTurnPlayer={currentTurnPlayer}
            timerState={isMyActiveTurn ? turnTimerMeta.state : null}
            isBusy={isBusy}
            onAction={onAction}
            onToggleSitOut={isOnlineMode ? onToggleSitOut : undefined}
          />
        )}
      </footer>

      {/* Online In-Game Leave / Official Ranked Forfeit Confirmation Modal */}
      {isOnlineMode && isLeaveModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#020a0d]/82 backdrop-blur-sm p-4 pb-[var(--safe-bottom-netlify)]"
          onClick={() => {
            if (!isBusy) setIsLeaveModalOpen(false);
          }}
          role="dialog"
          aria-modal="true"
          aria-labelledby="leave-online-modal-title"
        >
          <div
            className="w-full max-w-sm rounded-2xl arena-elevated border-rose-500/35 p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-rose-500/15 border border-rose-500/35 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-4.5 h-4.5 text-rose-400" />
                </div>
                <h2
                  id="leave-online-modal-title"
                  className="text-sm sm:text-base font-extrabold text-slate-100 leading-snug"
                >
                  {room.is_ranked ? '공식 랭크전을 기권하시겠습니까?' : '게임에서 나가시겠습니까?'}
                </h2>
              </div>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => setIsLeaveModalOpen(false)}
                aria-label="닫기"
                className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white flex items-center justify-center disabled:opacity-40 touch-manipulation shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {room.is_ranked ? (
              <div className="arena-inset border-rose-500/25 rounded-xl p-3.5 space-y-2">
                <p className="text-xs leading-relaxed text-slate-300">
                  지금 기권하면 현재 최하위 등수(
                  <span className="font-extrabold text-rose-300">예상 {expectedForfeitRank}위</span>
                  )로 패배가 즉시 확정되며 LP가 차감됩니다.{' '}
                  <span className="text-slate-400">
                    (단순히 창을 닫으면 로비에서 복귀할 수 있습니다.)
                  </span>
                </p>
                <p className="text-[11px] font-semibold text-[#D4B982] leading-snug pt-1.5 border-t border-white/10">
                  짧은 시간 내 반복 조기 기권 시 공식 랭크전 이용이 일시 제한됩니다.
                </p>
              </div>
            ) : (
              <p className="text-xs leading-relaxed text-slate-300 arena-inset rounded-xl p-3.5">
                진행 중인 게임에서 나가면 자동 폴드 및 자리비움 처리되며, 칩이 소진될 때까지
                블라인드가 자동 차감됩니다. 정말 나가시겠습니까?
              </p>
            )}

            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => setIsLeaveModalOpen(false)}
                className="min-h-[44px] rounded-xl bg-white/[0.06] hover:bg-white/[0.11] border border-white/10 text-slate-200 font-bold text-sm active:scale-[0.98] disabled:opacity-50 touch-manipulation transition"
              >
                계속 플레이
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void executeOnlineLeave()}
                className="min-h-[44px] rounded-xl bg-rose-600 hover:bg-rose-500 border border-rose-400/45 text-white font-extrabold text-sm shadow-lg shadow-rose-950/50 active:scale-[0.98] disabled:opacity-50 touch-manipulation transition"
              >
                {room.is_ranked
                  ? isBusy
                    ? '기권 처리 중...'
                    : '기권하고 나가기'
                  : isBusy
                    ? '나가는 중...'
                    : '나가기'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Interactive Hand Rankings Modal Overlay (does not unmount table or disrupt Realtime) */}
      <HandRankingsModal
        isOpen={isRankingsOpen}
        onClose={() => setIsRankingsOpen(false)}
        deckColorMode={isOnlineMode ? deckColorMode : '4color'}
        currentHandRank={isOnlineMode && !effectiveMyCardsHidden ? liveMyHand?.rank ?? null : null}
      />

      {/* Online Player Tier & Official Badge Detail Popover (NO exact LP shown) */}
      {isOnlineMode && (
        <PlayerBadgePopover
          meta={selectedPopover?.meta ?? null}
          displayNickname={selectedPopover?.displayNickname}
          onClose={() => setSelectedPopover(null)}
        />
      )}

      {/* Elimination Blind-Up & Final Turbo Center Arcade Banner (3.1s stay, pointer-events-none) */}
      <BlindEventBanner event={activeBlindBanner} />
      </div>
    </div>
  );
}
