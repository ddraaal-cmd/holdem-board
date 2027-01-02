import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, RotateCw } from 'lucide-react';
import {
  getTierFromLp,
  getTierProgress,
  TIER_BANDS,
  type TierInfo,
  type TierKey,
} from '../constants/badges';
import {
  playCardCarouselTick,
  playCardFlip,
  primeAudioOnGesture,
} from '../utils/soundEngine';

interface TierCarousel3DProps {
  userLp: number;
  /** Incrementing this nonce glides the carousel smoothly back to the user's own tier card */
  returnToMyTierNonce: number;
  /** Optional callback to open the full Tier Guide modal */
  onOpenTierGuide?: () => void;
}

type CardSuit = '♠' | '♥' | '♦' | '♣';

interface TierCardVisualSpec {
  rank: string;
  suit: CardSuit;
  suitColor: string;
  lpCornerLabel: string;
  isCourt: boolean;
  isAceSpade: boolean;
  isRoyal: boolean;
}

const TIER_CARD_SPECS: Record<TierKey, TierCardVisualSpec> = {
  ten: {
    rank: '10',
    suit: '♣',
    suitColor: '#059669',
    lpCornerLabel: '800 LP',
    isCourt: false,
    isAceSpade: false,
    isRoyal: false,
  },
  jack: {
    rank: 'J',
    suit: '♦',
    suitColor: '#2563EB',
    lpCornerLabel: '950 LP',
    isCourt: true,
    isAceSpade: false,
    isRoyal: false,
  },
  queen: {
    rank: 'Q',
    suit: '♥',
    suitColor: '#DC2626',
    lpCornerLabel: '1,100 LP',
    isCourt: true,
    isAceSpade: false,
    isRoyal: false,
  },
  king: {
    rank: 'K',
    suit: '♠',
    suitColor: '#111827',
    lpCornerLabel: '1,250 LP',
    isCourt: true,
    isAceSpade: false,
    isRoyal: false,
  },
  ace: {
    rank: 'A',
    suit: '♠',
    suitColor: '#111827',
    lpCornerLabel: '1,400 LP',
    isCourt: false,
    isAceSpade: true,
    isRoyal: false,
  },
  royal: {
    rank: '♛',
    suit: '♠',
    suitColor: '#111827',
    lpCornerLabel: '1,600+ LP',
    isCourt: true,
    isAceSpade: false,
    isRoyal: true,
  },
};

const CARD_COUNT = TIER_BANDS.length;
const TAP_THRESHOLD_PX = 12;
const SNAP_SPEED_THRESHOLD = 0.00055; // cards per ms

function wrapIndex(rawIndex: number, count: number): number {
  return ((rawIndex % count) + count) % count;
}

function shortestCircularDiff(targetIndex: number, currentPos: number, count: number): number {
  let diff = (((targetIndex - currentPos) % count) + count) % count;
  if (diff > count / 2) diff -= count;
  return diff;
}

/** Crisp broadcast vector center motif — single clean element per card */
function BroadcastCardCenterMotif({
  tierKey,
  suitColor,
}: {
  tierKey: TierKey;
  suitColor: string;
}) {
  if (tierKey === 'ten') {
    return (
      <svg
        viewBox="0 0 64 64"
        className="w-11 h-11 sm:w-12 sm:h-12"
        aria-hidden="true"
      >
        <circle cx="32" cy="21" r="10.5" fill={suitColor} />
        <circle cx="21" cy="35" r="10.5" fill={suitColor} />
        <circle cx="43" cy="35" r="10.5" fill={suitColor} />
        <path d="M32 34L25.5 52H38.5L32 34Z" fill={suitColor} />
      </svg>
    );
  }

  if (tierKey === 'jack') {
    // Minimal geometric knight crest / emblem + cobalt diamond accent
    return (
      <svg
        viewBox="0 0 64 76"
        className="w-12 h-14 sm:w-[52px] sm:h-[62px]"
        aria-hidden="true"
      >
        <path
          d="M32 8L50 15V34C50 47.5 42 57.5 32 63C22 57.5 14 47.5 14 34V15L32 8Z"
          fill="none"
          stroke="#D4B982"
          strokeWidth="2.1"
          strokeLinejoin="round"
        />
        <path
          d="M32 14L44 19V33.5C44 43.2 38.5 50.8 32 55C25.5 50.8 20 43.2 20 33.5V19L32 14Z"
          fill="#2563EB"
          fillOpacity="0.08"
          stroke="#D4B982"
          strokeWidth="1"
          strokeOpacity="0.7"
        />
        <path d="M32 21L41 35L32 49L23 35L32 21Z" fill={suitColor} />
        <path d="M32 27L36.2 35L32 43L27.8 35L32 27Z" fill="#F8FAFC" fillOpacity="0.28" />
      </svg>
    );
  }

  if (tierKey === 'queen') {
    // Minimal geometric tiara + crimson heart accent
    return (
      <svg
        viewBox="0 0 64 76"
        className="w-12 h-14 sm:w-[52px] sm:h-[62px]"
        aria-hidden="true"
      >
        <path
          d="M14 31L20 18L26.5 25.5L32 13L37.5 25.5L44 18L50 31H14Z"
          fill="none"
          stroke="#D4B982"
          strokeWidth="2.2"
          strokeLinejoin="round"
        />
        <circle cx="32" cy="10.5" r="2.1" fill="#D4B982" />
        <circle cx="19.5" cy="15.5" r="1.6" fill="#D4B982" />
        <circle cx="44.5" cy="15.5" r="1.6" fill="#D4B982" />
        <path d="M16 35H48" stroke="#D4B982" strokeWidth="1.6" strokeLinecap="round" />
        <path
          d="M32 61C32 61 19 52.4 19 44.6C19 40.5 22.1 37.8 25.8 37.8C28.4 37.8 30.6 39.2 32 41.4C33.4 39.2 35.6 37.8 38.2 37.8C41.9 37.8 45 40.5 45 44.6C45 52.4 32 61 32 61Z"
          fill={suitColor}
        />
      </svg>
    );
  }

  if (tierKey === 'king') {
    // Minimal architectural crown + charcoal spade
    return (
      <svg
        viewBox="0 0 64 76"
        className="w-12 h-14 sm:w-[52px] sm:h-[62px]"
        aria-hidden="true"
      >
        <path
          d="M12 31L15.5 14L25 23L32 11L39 23L48.5 14L52 31H12Z"
          fill="#D4B982"
          fillOpacity="0.16"
          stroke="#D4B982"
          strokeWidth="2.2"
          strokeLinejoin="round"
        />
        <rect x="13" y="33.5" width="38" height="3.2" rx="1.6" fill="#D4B982" />
        <path
          d="M32 40C32 40 20 49.4 20 55.2C20 58.6 22.6 61 25.8 61C27.9 61 29.6 59.9 30.8 58.3L28.5 65.5H35.5L33.2 58.3C34.4 59.9 36.1 61 38.2 61C41.4 61 44 58.6 44 55.2C44 49.4 32 40 32 40Z"
          fill={suitColor}
        />
      </svg>
    );
  }

  if (tierKey === 'ace') {
    // Iconic heavyweight standalone Ace of Spades — strictly NO circular ring/border
    return (
      <svg
        viewBox="0 0 64 72"
        className="w-14 h-16 sm:w-[60px] sm:h-[68px]"
        aria-hidden="true"
      >
        <path
          d="M32 6C32 6 10 25.8 10 39.2C10 47.4 16.2 53 23.4 53C27.1 53 30.1 51.4 32 48.8C33.9 51.4 36.9 53 40.6 53C47.8 53 54 47.4 54 39.2C54 25.8 32 6 32 6Z"
          fill={suitColor}
        />
        <path d="M32 46.5L23.5 65H40.5L32 46.5Z" fill={suitColor} />
        <path
          d="M32 16.5C32 16.5 23 27 21 36.5"
          stroke="#F8FAFC"
          strokeOpacity="0.18"
          strokeWidth="2.2"
          strokeLinecap="round"
          fill="none"
        />
      </svg>
    );
  }

  // Royal tier: restrained champagne gold royal crown + heavyweight charcoal spade
  return (
    <svg
      viewBox="0 0 64 76"
      className="w-13 h-15 sm:w-[56px] sm:h-[64px]"
      aria-hidden="true"
    >
      <path
        d="M14 27L18 12L26 20L32 9L38 20L46 12L50 27H14Z"
        fill="#D4B982"
        stroke="#B89B5E"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <rect x="15" y="29.5" width="34" height="2.8" rx="1.4" fill="#B89B5E" />
      <path
        d="M32 36C32 36 16.5 47.8 16.5 55.2C16.5 59.8 20 63 24.4 63C27 63 29.2 61.7 30.6 59.8L27.5 68H36.5L33.4 59.8C34.8 61.7 37 63 39.6 63C44 63 47.5 59.8 47.5 55.2C47.5 47.8 32 36 32 36Z"
        fill={suitColor}
      />
      <path
        d="M32 45.5L35.2 52L32 58.5L28.8 52L32 45.5Z"
        fill="#D4B982"
      />
    </svg>
  );
}

export function TierCarousel3D({
  userLp,
  returnToMyTierNonce,
  onOpenTierGuide,
}: TierCarousel3DProps) {
  const safeUserLp = Number.isFinite(userLp) ? Math.max(0, Math.floor(userLp)) : 1000;
  const userTier = useMemo(() => getTierFromLp(safeUserLp), [safeUserLp]);
  const myTierIndex = useMemo(
    () => Math.max(0, TIER_BANDS.findIndex((t) => t.key === userTier.key)),
    [userTier.key],
  );

  const [activeIndex, setActiveIndex] = useState<number>(myTierIndex);
  const [isFlipped, setIsFlipped] = useState<boolean>(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const slotRefs = useRef<Array<HTMLDivElement | null>>([]);

  // Continuous carousel physics state (pure refs -> 60fps zero React re-renders)
  const posRef = useRef<number>(myTierIndex);
  const velRef = useRef<number>(0); // cards per ms
  const snapTargetRef = useRef<number | null>(null);
  const lastCrossedIntRef = useRef<number>(myTierIndex);
  const rafIdRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number>(0);
  const reducedMotionRef = useRef<boolean>(false);
  const initializedMyTierRef = useRef<number>(myTierIndex);

  // Drag gesture state
  const pointerStateRef = useRef<{
    active: boolean;
    pointerId: number | null;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    lastTime: number;
    totalTravel: number;
    isDragging: boolean;
    clickedSlotIndex: number | null;
  }>({
    active: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    lastTime: 0,
    totalTravel: 0,
    isDragging: false,
    clickedSlotIndex: null,
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    reducedMotionRef.current = mq.matches;
    const handleChange = (e: MediaQueryListEvent) => {
      reducedMotionRef.current = e.matches;
    };
    mq.addEventListener?.('change', handleChange);
    return () => mq.removeEventListener?.('change', handleChange);
  }, []);

  const renderSlotTransforms = useCallback(() => {
    const stageWidth = stageRef.current?.clientWidth ?? 360;
    const isCompact = stageWidth < 400;
    const radiusX = isCompact ? Math.min(132, stageWidth * 0.36) : Math.min(176, stageWidth * 0.38);
    const radiusZ = isCompact ? 110 : 140;
    const currentPos = posRef.current;

    for (let i = 0; i < CARD_COUNT; i++) {
      const el = slotRefs.current[i];
      if (!el) continue;

      const diff = shortestCircularDiff(i, currentPos, CARD_COUNT);
      const theta = (diff / CARD_COUNT) * Math.PI * 2;
      const sinT = Math.sin(theta);
      const cosT = Math.cos(theta);
      const depth01 = (cosT + 1) * 0.5; // 1.0 front center, 0.0 back

      const x = sinT * radiusX;
      const z = (cosT - 1) * radiusZ;
      const scale = 0.68 + 0.32 * depth01;
      const rotY = -sinT * 30;
      // Keep front & adjacent side cards solid (opaque) with natural lighting falloff;
      // fade opacity only for rear-arc cards so distant cards never bleed through side cards.
      const opacity =
        depth01 >= 0.55
          ? 1
          : depth01 <= 0.26
            ? 0
            : (depth01 - 0.26) / (0.55 - 0.26);
      const brightness = 0.66 + 0.34 * depth01;
      const zIndex = Math.round(depth01 * 100);

      el.style.transform = `translate3d(calc(-50% + ${x.toFixed(2)}px), -50%, ${z.toFixed(2)}px) rotateY(${rotY.toFixed(2)}deg) scale(${scale.toFixed(4)})`;
      el.style.opacity = opacity.toFixed(3);
      el.style.filter = depth01 > 0.96 ? 'none' : `brightness(${brightness.toFixed(3)})`;
      el.style.zIndex = String(zIndex);
      el.style.pointerEvents = depth01 > 0.4 ? 'auto' : 'none';
    }
  }, []);

  const syncCrossedSlot = useCallback((speedMagnitude: number, playAudio: boolean) => {
    const nearestInt = Math.round(posRef.current);
    if (nearestInt !== lastCrossedIntRef.current) {
      lastCrossedIntRef.current = nearestInt;
      const wrapped = wrapIndex(nearestInt, CARD_COUNT);
      setActiveIndex(wrapped);
      setIsFlipped(false);
      if (playAudio) {
        playCardCarouselTick(Math.max(0.45, Math.min(2.3, speedMagnitude * 110)));
      }
    }
  }, []);

  const stopAnimation = useCallback(() => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    lastFrameTimeRef.current = 0;
  }, []);

  const startAnimation = useCallback(() => {
    if (rafIdRef.current !== null) return;
    lastFrameTimeRef.current = performance.now();

    const step = (now: number) => {
      const dt = Math.min(40, Math.max(4, now - (lastFrameTimeRef.current || now)));
      lastFrameTimeRef.current = now;

      if (pointerStateRef.current.isDragging) {
        renderSlotTransforms();
        rafIdRef.current = window.requestAnimationFrame(step);
        return;
      }

      if (snapTargetRef.current !== null) {
        const diff = snapTargetRef.current - posRef.current;
        const speed = Math.abs(diff) / dt;
        const ease = reducedMotionRef.current ? 0.38 : 1 - Math.pow(0.0008, dt / 1000);
        posRef.current += diff * ease;
        syncCrossedSlot(speed * 0.45, true);
        renderSlotTransforms();

        if (Math.abs(snapTargetRef.current - posRef.current) < 0.0012) {
          posRef.current = snapTargetRef.current;
          snapTargetRef.current = null;
          velRef.current = 0;
          syncCrossedSlot(0.004, false);
          renderSlotTransforms();
          stopAnimation();
          return;
        }

        rafIdRef.current = window.requestAnimationFrame(step);
        return;
      }

      // Inertial coasting
      if (Math.abs(velRef.current) > SNAP_SPEED_THRESHOLD) {
        posRef.current += velRef.current * dt;
        const friction = reducedMotionRef.current ? 0.78 : 0.928;
        velRef.current *= Math.pow(friction, dt / 16.67);
        syncCrossedSlot(Math.abs(velRef.current), true);
        renderSlotTransforms();
        rafIdRef.current = window.requestAnimationFrame(step);
        return;
      }

      // Settle smoothly onto nearest slot (NEVER forces return to user's own tier)
      velRef.current = 0;
      snapTargetRef.current = Math.round(posRef.current);
      rafIdRef.current = window.requestAnimationFrame(step);
    };

    rafIdRef.current = window.requestAnimationFrame(step);
  }, [renderSlotTransforms, stopAnimation, syncCrossedSlot]);

  // Initial mount & resize layout synchronization
  useEffect(() => {
    renderSlotTransforms();
    const onResize = () => renderSlotTransforms();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      stopAnimation();
    };
  }, [renderSlotTransforms, stopAnimation]);

  // Sync initial carousel focus when profile LP first hydrates from Supabase
  useEffect(() => {
    if (initializedMyTierRef.current === myTierIndex) return;
    initializedMyTierRef.current = myTierIndex;
    const delta = shortestCircularDiff(myTierIndex, posRef.current, CARD_COUNT);
    snapTargetRef.current = posRef.current + delta;
    velRef.current = 0;
    setIsFlipped(false);
    startAnimation();
  }, [myTierIndex, startAnimation]);

  // Explicit smooth return when user taps the top-left HUD profile pill
  useEffect(() => {
    if (returnToMyTierNonce <= 0) return;
    primeAudioOnGesture();
    const delta = shortestCircularDiff(myTierIndex, posRef.current, CARD_COUNT);
    snapTargetRef.current = posRef.current + delta;
    velRef.current = 0;
    setIsFlipped(false);
    startAnimation();
  }, [returnToMyTierNonce, myTierIndex, startAnimation]);

  const rotateBySteps = useCallback(
    (deltaSteps: number) => {
      primeAudioOnGesture();
      const base = snapTargetRef.current ?? Math.round(posRef.current);
      snapTargetRef.current = base + deltaSteps;
      velRef.current = 0;
      setIsFlipped(false);
      startAnimation();
    },
    [startAnimation],
  );

  const rotateToCardIndex = useCallback(
    (targetIdx: number) => {
      primeAudioOnGesture();
      const delta = shortestCircularDiff(targetIdx, posRef.current, CARD_COUNT);
      if (Math.abs(delta) < 0.05) {
        setIsFlipped((prev) => !prev);
        playCardFlip();
        return;
      }
      snapTargetRef.current = posRef.current + delta;
      velRef.current = 0;
      setIsFlipped(false);
      startAnimation();
    },
    [startAnimation],
  );

  const handleToggleFlip = useCallback(() => {
    primeAudioOnGesture();
    setIsFlipped((prev) => !prev);
    playCardFlip();
  }, []);

  // Pointer & touch handlers (Defense #1: immediate audio unlock on first pointerdown/touchstart)
  const handleTouchStart = () => {
    primeAudioOnGesture();
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    primeAudioOnGesture();

    const targetEl = e.target as HTMLElement | null;
    const slotAttr = targetEl?.closest<HTMLElement>('[data-card-index]')?.dataset.cardIndex;
    const clickedSlotIndex = slotAttr !== undefined ? Number(slotAttr) : null;

    snapTargetRef.current = null;
    velRef.current = 0;
    pointerStateRef.current = {
      active: true,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      lastTime: performance.now(),
      totalTravel: 0,
      isDragging: false,
      clickedSlotIndex: Number.isInteger(clickedSlotIndex) ? clickedSlotIndex : null,
    };

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events where pointer capture is unavailable
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const ps = pointerStateRef.current;
    if (!ps.active || ps.pointerId !== e.pointerId) return;

    const now = performance.now();
    const dx = e.clientX - ps.lastX;
    const dyStep = e.clientY - ps.lastY;
    const dy = e.clientY - ps.startY;
    const totalDx = e.clientX - ps.startX;
    ps.totalTravel += Math.hypot(dx, dyStep);
    const frameTravel = Math.hypot(e.clientX - ps.startX, e.clientY - ps.startY);
    if (frameTravel > ps.totalTravel) {
      ps.totalTravel = frameTravel;
    }

    if (!ps.isDragging && Math.abs(totalDx) > 5 && Math.abs(totalDx) >= Math.abs(dy) * 0.75) {
      ps.isDragging = true;
      startAnimation();
    }

    if (ps.isDragging) {
      const stageWidth = stageRef.current?.clientWidth ?? 360;
      const pxPerCard = Math.max(105, Math.min(152, stageWidth * 0.36));
      const deltaPos = -dx / pxPerCard;
      posRef.current += deltaPos;

      const dt = Math.max(4, now - ps.lastTime);
      const instVel = deltaPos / dt;
      velRef.current = velRef.current * 0.55 + instVel * 0.45;

      syncCrossedSlot(Math.abs(velRef.current), true);
      renderSlotTransforms();
    }

    ps.lastX = e.clientX;
    ps.lastY = e.clientY;
    ps.lastTime = now;
  };

  const finishPointerGesture = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const ps = pointerStateRef.current;
    if (!ps.active || ps.pointerId !== e.pointerId) return;

    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }

    const totalDistance = Math.max(
      ps.totalTravel,
      Math.hypot(e.clientX - ps.startX, e.clientY - ps.startY),
    );
    const clickedSlot = ps.clickedSlotIndex;
    const wasDragging = ps.isDragging;

    ps.active = false;
    ps.pointerId = null;
    ps.isDragging = false;
    ps.clickedSlotIndex = null;

    if (!cancelled && totalDistance <= TAP_THRESHOLD_PX) {
      // Clean tap (<= 12px): flip centered card OR smoothly center clicked side card
      if (clickedSlot !== null && clickedSlot !== activeIndex) {
        rotateToCardIndex(clickedSlot);
      } else if (clickedSlot === activeIndex) {
        handleToggleFlip();
      }
      return;
    }

    if (wasDragging) {
      // Allow crisp inertial spin; boost subtly if user released mid-flick
      const elapsedSinceLastMove = performance.now() - ps.lastTime;
      if (elapsedSinceLastMove > 90) {
        velRef.current = 0;
      } else {
        const maxVel = reducedMotionRef.current ? 0.004 : 0.022;
        velRef.current = Math.max(-maxVel, Math.min(maxVel, velRef.current * 1.15));
      }
      if (Math.abs(velRef.current) <= SNAP_SPEED_THRESHOLD) {
        snapTargetRef.current = Math.round(posRef.current);
      }
      startAnimation();
    }
  };

  const handleStageKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      rotateBySteps(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      rotateBySteps(1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleToggleFlip();
    }
  };

  // Fixed-height gauge comparing currently centered card vs user's actual LP
  const centeredTier: TierInfo = TIER_BANDS[activeIndex] ?? TIER_BANDS[0];
  const gaugeState = useMemo(() => {
    if (activeIndex === myTierIndex) {
      const progress = getTierProgress(safeUserLp);
      if (progress.isMaxTier) {
        return {
          statusTag: 'MY TIER',
          statusTone: 'gold' as const,
          headline: '최고 티어 달성 · ♛ Royal',
          rightValue: 'MAX',
          percent: 100,
          barTone: 'gold' as const,
        };
      }
      return {
        statusTag: 'MY TIER',
        statusTone: 'emerald' as const,
        headline: `다음 ${progress.nextTier?.shortName} 티어까지 ${progress.lpToNext.toLocaleString()} LP`,
        rightValue: `${progress.progressPercent}%`,
        percent: progress.progressPercent,
        barTone: 'emerald' as const,
      };
    }

    if (activeIndex > myTierIndex) {
      const neededLp = Math.max(1, centeredTier.minLp - safeUserLp);
      const pct = Math.min(
        99,
        Math.max(0, Math.floor((safeUserLp / Math.max(1, centeredTier.minLp)) * 100)),
      );
      return {
        statusTag: '목표 티어',
        statusTone: 'gold' as const,
        headline: `${centeredTier.title}까지 ${neededLp.toLocaleString()} LP 필요`,
        rightValue: `${pct}%`,
        percent: pct,
        barTone: 'gold' as const,
      };
    }

    return {
      statusTag: '달성 완료',
      statusTone: 'emerald' as const,
      headline: `${centeredTier.title} · ${centeredTier.rangeLabel}`,
      rightValue: '100% ✓',
      percent: 100,
      barTone: 'emerald' as const,
    };
  }, [activeIndex, myTierIndex, safeUserLp, centeredTier]);

  return (
    <div className="w-full flex-1 min-h-0 flex flex-col items-center justify-center">
      {/* 3D Infinite Circular Stage (flex-1 min-h-0 + compact scale(0.9) under <=740px height) */}
      <div
        ref={stageRef}
        role="region"
        aria-roledescription="carousel"
        aria-label="티어 카드 3D 캐러셀"
        tabIndex={0}
        onTouchStart={handleTouchStart}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishPointerGesture(e, false)}
        onPointerCancel={(e) => finishPointerGesture(e, true)}
        onKeyDown={handleStageKeyDown}
        className="tier-carousel-stage lobby-carousel-stage relative w-full flex-1 min-h-0 max-h-[214px] sm:max-h-[238px] h-[214px] sm:h-[238px] flex items-center justify-center outline-none focus-visible:ring-1 focus-visible:ring-emerald-400/50 rounded-2xl cursor-grab active:cursor-grabbing"
      >
        {/* Subtle ambient emerald floor glow beneath center card */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 w-40 h-7 rounded-full blur-xl bg-emerald-500/20"
        />

        {/* Desktop / subtle side chevron hints */}
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => rotateBySteps(-1)}
          aria-label="이전 티어 카드"
          className="hidden sm:flex absolute left-1 top-1/2 -translate-y-1/2 z-[120] w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 items-center justify-center transition active:scale-95"
        >
          <ChevronLeft className="w-4 h-4" />
        </button>
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => rotateBySteps(1)}
          aria-label="다음 티어 카드"
          className="hidden sm:flex absolute right-1 top-1/2 -translate-y-1/2 z-[120] w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 items-center justify-center transition active:scale-95"
        >
          <ChevronRight className="w-4 h-4" />
        </button>

        <div className="lobby-carousel-orbit relative w-full h-full [transform-style:preserve-3d]">
        {TIER_BANDS.map((tier, idx) => {
          const spec = TIER_CARD_SPECS[tier.key];
          const isMyTier = idx === myTierIndex;
          const isCentered = idx === activeIndex;
          const cardFlipped = isCentered && isFlipped;
          const tierStatusText = isMyTier
            ? '현재 내 티어'
            : idx < myTierIndex
              ? '달성 완료'
              : `+${Math.max(1, tier.minLp - safeUserLp).toLocaleString()} LP 필요`;

          return (
            <div
              key={tier.key}
              ref={(el) => {
                slotRefs.current[idx] = el;
              }}
              data-card-index={idx}
              className="card-slot w-[118px] h-[165px] sm:w-[132px] sm:h-[185px] aspect-[5/7]"
            >
              {/* Outside-above MY TIER badge (never occludes front face) */}
              {isMyTier && (
                <div
                  className="pointer-events-none absolute -top-6 left-1/2 -translate-x-1/2 px-2 py-0.5 rounded-md bg-[#07241D]/95 border border-emerald-400/55 text-[9.5px] font-extrabold tracking-[0.1em] text-emerald-300 whitespace-nowrap shadow-[0_4px_14px_rgba(16,185,129,0.28)]"
                >
                  MY TIER
                </div>
              )}

              {/* Layer 2: Dedicated 3D Flipper completely isolated from .card-slot orbit/scale */}
              <div className={`card-flipper ${cardFlipped ? 'is-flipped' : ''}`}>
                {/* FRONT FACE: v4 Broadcast Poker Style */}
                <div
                  className={`card-face card-face-front bg-[#F8FAFC] flex flex-col justify-between p-2.5 sm:p-3 select-none ${
                    isMyTier
                      ? 'ring-2 ring-emerald-400/80 shadow-[0_0_26px_rgba(16,185,129,0.34),0_16px_30px_rgba(0,0,0,0.52)]'
                      : 'border border-slate-300/80 shadow-[0_14px_28px_rgba(0,0,0,0.48)]'
                  }`}
                >
                  {/* Court / Royal thin champagne gold inner hairline frame */}
                  {spec.isCourt && (
                    <div
                      aria-hidden="true"
                      className={`pointer-events-none absolute inset-[4.5px] rounded-[10px] border ${
                        spec.isRoyal
                          ? 'border-[#D4B982]/90 shadow-[inset_0_0_0_2px_rgba(248,250,252,1),inset_0_0_0_3px_rgba(212,185,130,0.45)]'
                          : 'border-[#D4B982]/70'
                      }`}
                    />
                  )}

                  {/* Top-Left Corner Rank + Suit Index */}
                  <div className="relative z-10 flex items-start justify-between">
                    <div
                      className="flex flex-col items-center leading-none"
                      style={{ color: spec.isRoyal ? '#9E7F40' : spec.suitColor }}
                    >
                      <span className="text-[17px] sm:text-[19px] font-black tracking-tighter">
                        {spec.rank}
                      </span>
                      <span
                        className="text-[12px] sm:text-[13px] font-bold mt-0.5"
                        style={{ color: spec.suitColor }}
                      >
                        {spec.suit}
                      </span>
                    </div>

                    <span className="text-[8.5px] font-extrabold uppercase tracking-[0.08em] text-slate-400">
                      {tier.key === 'royal' ? 'ROYAL' : 'TIER'}
                    </span>
                  </div>

                  {/* Single Clean Broadcast Center Element */}
                  <div className="relative z-10 flex-1 flex items-center justify-center my-0.5">
                    <BroadcastCardCenterMotif tierKey={tier.key} suitColor={spec.suitColor} />
                  </div>

                  {/* Bottom Corner: Required LP */}
                  <div className="relative z-10 flex items-end justify-between gap-1">
                    <span className="text-[9px] font-bold text-slate-400 truncate">
                      {tier.key === 'royal' ? 'Royal' : tier.title}
                    </span>
                    <span className="text-[9.5px] sm:text-[10px] font-mono font-extrabold text-slate-700 tracking-tight whitespace-nowrap">
                      {spec.lpCornerLabel}
                    </span>
                  </div>
                </div>

                {/* BACK FACE: Deep Teal + Emerald + Champagne Gold Mind Sports Pattern */}
                <div
                  className={`card-face card-face-back tier-card-back-pattern p-2.5 flex flex-col justify-between text-center select-none ${
                    isMyTier
                      ? 'ring-2 ring-emerald-400/75 shadow-[0_0_24px_rgba(16,185,129,0.32)]'
                      : 'border border-[#D4B982]/45 shadow-[0_14px_28px_rgba(0,0,0,0.52)]'
                  }`}
                >
                  {/* Thin Geometric Champagne Gold Inner Border */}
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-[6px] rounded-[9px] border border-[#D4B982]/40"
                  />

                  <div className="relative z-10 flex items-center justify-between text-[8.5px] font-extrabold tracking-[0.12em] text-[#D4B982]/90 px-0.5 pt-0.5">
                    <span>POCKET</span>
                    <span>ARENA</span>
                  </div>

                  <div className="relative z-10 space-y-1 px-1">
                    <div className="mx-auto w-8 h-8 rounded-lg bg-emerald-500/15 border border-[#D4B982]/45 flex items-center justify-center text-[#D4B982] text-sm font-black">
                      ♠
                    </div>
                    <div className="text-xs font-black text-slate-50 leading-tight">
                      {tier.key === 'royal' ? '♛ Royal 티어' : tier.title}
                    </div>
                    <div className="text-[10px] font-mono font-bold text-[#D4B982]">
                      {tier.rangeLabel}
                    </div>
                    {tier.note && (
                      <div className="text-[9px] text-slate-300/90 leading-snug line-clamp-2">
                        {tier.note}
                      </div>
                    )}
                  </div>

                  <div className="relative z-10 pb-0.5">
                    <span
                      className={`inline-block px-2 py-0.5 rounded-md text-[9px] font-extrabold border ${
                        isMyTier
                          ? 'bg-emerald-500/20 border-emerald-400/50 text-emerald-200'
                          : idx < myTierIndex
                            ? 'bg-emerald-500/12 border-emerald-400/35 text-emerald-300'
                            : 'bg-[#061317]/75 border-[#D4B982]/35 text-[#D4B982]'
                      }`}
                    >
                      {tierStatusText}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          );
        })}
        </div>
      </div>

      {/* Compact Flip Helper Button + Tier Guide Shortcut */}
      <div className="lobby-flip-controls shrink-0 flex items-center justify-center gap-2.5 mt-0.5 mb-2">
        <button
          type="button"
          onClick={handleToggleFlip}
          aria-pressed={isFlipped}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 text-[10.5px] font-semibold text-slate-300 hover:text-emerald-200 active:scale-95 touch-manipulation transition"
        >
          <RotateCw
            className={`w-3 h-3 text-emerald-400 transition-transform duration-300 ${
              isFlipped ? 'rotate-180' : ''
            }`}
          />
          <span>{isFlipped ? '앞면 보기' : '탭해서 뒤집기'}</span>
        </button>

        {onOpenTierGuide && (
          <button
            type="button"
            onClick={onOpenTierGuide}
            className="px-2 py-1 rounded-lg bg-white/[0.03] hover:bg-white/[0.07] border border-white/[0.08] text-[10px] font-semibold text-slate-400 hover:text-[#D4B982] active:scale-95 touch-manipulation transition"
          >
            전체 기준표
          </button>
        )}
      </div>

      {/* Fixed-Height Tier Promotion Gauge (zero vertical layout bounce across card switches) */}
      <div className="lobby-gauge shrink-0 w-full h-[54px] rounded-xl arena-panel px-3 py-2 flex flex-col justify-between">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              className={`px-1.5 py-[1px] rounded text-[9px] font-extrabold tracking-wide shrink-0 border ${
                gaugeState.statusTone === 'emerald'
                  ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-300'
                  : 'bg-[#D4B982]/14 border-[#D4B982]/35 text-[#D4B982]'
              }`}
            >
              {gaugeState.statusTag}
            </span>
            <span className="text-[11px] font-bold text-slate-200 truncate">
              {gaugeState.headline}
            </span>
          </div>
          <span
            className={`text-[11px] font-mono font-extrabold shrink-0 ${
              gaugeState.barTone === 'emerald' ? 'text-emerald-300' : 'text-[#D4B982]'
            }`}
          >
            {gaugeState.rightValue}
          </span>
        </div>

        <div className="h-1.5 w-full rounded-full bg-[#051014] border border-white/[0.07] overflow-hidden">
          <div
            className={`h-full rounded-full transition-all duration-300 ${
              gaugeState.barTone === 'emerald'
                ? 'bg-gradient-to-r from-[#0B9668] via-[#10B981] to-[#34D399]'
                : 'bg-gradient-to-r from-[#9E7F40] to-[#D4B982]'
            }`}
            style={{ width: `${gaugeState.percent}%` }}
          />
        </div>
      </div>
    </div>
  );
}
