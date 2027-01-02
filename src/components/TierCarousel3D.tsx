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
const TAP_THRESHOLD_PX = 8; // Strictly < 8px total movement counts as a tap
const DRAG_START_PX = 6;
const DISTANCE_SNAP_RATIO = 0.17; // >= 17% of card width (~20-23px) advances to next/prev card
const FLICK_VEL_PX_PER_MS = 0.22; // Light thumb flick (~220 px/s) advances cleanly
const HARD_FLICK_VEL_PX_PER_MS = 0.95; // Fast flick spins 2-3 cards
const VELOCITY_WINDOW_MS = 90;
const VELOCITY_STALE_MS = 85;
const SIDE_CARD_VISUAL_DIFF_THRESHOLD = 0.35;

interface DragSample {
  x: number;
  pos: number;
  t: number;
}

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
  const slotDepthsRef = useRef<number[]>(Array(CARD_COUNT).fill(0));

  // Continuous carousel physics state (pure refs -> 60fps zero React re-renders)
  const posRef = useRef<number>(myTierIndex);
  const snapTargetRef = useRef<number | null>(null);
  const lastCrossedIntRef = useRef<number>(myTierIndex);
  const rafIdRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number>(0);
  const reducedMotionRef = useRef<boolean>(false);
  const initializedMyTierRef = useRef<number>(myTierIndex);

  // Drag gesture state + window fallback cleanup
  const windowListenersCleanupRef = useRef<(() => void) | null>(null);
  const pointerStateRef = useRef<{
    active: boolean;
    pointerId: number | null;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    lastTime: number;
    lastMoveStamp: number;
    totalTravel: number;
    isDragging: boolean;
    dragStartPos: number;
    baseSlotIndex: number;
    clickedSlotIndex: number | null;
    samples: DragSample[];
  }>({
    active: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    lastTime: 0,
    lastMoveStamp: -1,
    totalTravel: 0,
    isDragging: false,
    dragStartPos: myTierIndex,
    baseSlotIndex: myTierIndex,
    clickedSlotIndex: null,
    samples: [],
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
      slotDepthsRef.current[i] = depth01;

      el.style.transform = `translate3d(calc(-50% + ${x.toFixed(2)}px), -50%, ${z.toFixed(2)}px) rotateY(${rotY.toFixed(2)}deg) scale(${scale.toFixed(4)})`;
      el.style.opacity = opacity.toFixed(3);
      el.style.filter = depth01 > 0.96 ? 'none' : `brightness(${brightness.toFixed(3)})`;
      el.style.zIndex = String(zIndex);
      el.style.pointerEvents = depth01 > 0.4 ? 'auto' : 'none';
    }
  }, []);

  /**
   * 3D-safe visual hit-test: checks visible card bounding boxes from frontmost (highest depth)
   * to backmost so negative-Z side cards are always accurately tapped even when preserve-3d
   * ancestor planes sit at z=0.
   */
  const resolveSlotAtPoint = useCallback((clientX: number, clientY: number, fallbackTarget: EventTarget | null): number | null => {
    const candidates: Array<{ idx: number; depth: number; el: HTMLDivElement }> = [];
    for (let i = 0; i < CARD_COUNT; i++) {
      const el = slotRefs.current[i];
      const depth = slotDepthsRef.current[i] ?? 0;
      if (!el || depth <= 0.4) continue;
      candidates.push({ idx: i, depth, el });
    }
    candidates.sort((a, b) => b.depth - a.depth);

    for (const c of candidates) {
      const rect = c.el.getBoundingClientRect();
      if (
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      ) {
        return c.idx;
      }
    }

    const targetEl = fallbackTarget instanceof HTMLElement ? fallbackTarget : null;
    const attr = targetEl?.closest<HTMLElement>('[data-card-index]')?.dataset.cardIndex;
    const parsed = attr !== undefined ? Number(attr) : NaN;
    return Number.isInteger(parsed) ? parsed : null;
  }, []);

  const syncCrossedSlot = useCallback((speedMagnitude: number, playAudio: boolean) => {
    const nearestInt = Math.round(posRef.current);
    if (nearestInt !== lastCrossedIntRef.current) {
      lastCrossedIntRef.current = nearestInt;
      const wrapped = wrapIndex(nearestInt, CARD_COUNT);
      setActiveIndex(wrapped);
      setIsFlipped(false);
      if (playAudio) {
        playCardCarouselTick(Math.max(0.45, Math.min(2.3, speedMagnitude * 115)));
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

  const detachWindowPointerListeners = useCallback(() => {
    if (windowListenersCleanupRef.current) {
      windowListenersCleanupRef.current();
      windowListenersCleanupRef.current = null;
    }
  }, []);

  const startAnimation = useCallback(() => {
    // Always cancel any prior frame loop first so rapid consecutive gestures never compete
    stopAnimation();
    lastFrameTimeRef.current = performance.now();

    const step = (now: number) => {
      const dt = Math.min(40, Math.max(4, now - (lastFrameTimeRef.current || now)));
      lastFrameTimeRef.current = now;

      if (pointerStateRef.current.active && pointerStateRef.current.isDragging) {
        renderSlotTransforms();
        rafIdRef.current = window.requestAnimationFrame(step);
        return;
      }

      // Guarantee an exact integer snap target whenever the pointer is not dragging
      if (snapTargetRef.current === null) {
        snapTargetRef.current = Math.round(posRef.current);
      }

      const targetInt = Math.round(snapTargetRef.current);
      const diff = targetInt - posRef.current;
      const ease = reducedMotionRef.current ? 0.48 : 1 - Math.pow(0.00008, dt / 1000);
      const stepDelta = diff * ease;
      const speed = Math.abs(stepDelta) / dt;

      posRef.current += stepDelta;
      syncCrossedSlot(Math.max(speed * 1.15, 0.006), true);
      renderSlotTransforms();

      if (Math.abs(targetInt - posRef.current) < 0.003) {
        const settledWrapped = wrapIndex(targetInt, CARD_COUNT);
        posRef.current = settledWrapped;
        lastCrossedIntRef.current = settledWrapped;
        snapTargetRef.current = null;
        setActiveIndex(settledWrapped);
        renderSlotTransforms();
        stopAnimation();
        return;
      }

      rafIdRef.current = window.requestAnimationFrame(step);
    };

    rafIdRef.current = window.requestAnimationFrame(step);
  }, [renderSlotTransforms, stopAnimation, syncCrossedSlot]);

  const snapToIntegerTarget = useCallback(
    (targetInt: number) => {
      snapTargetRef.current = Math.round(targetInt);
      startAnimation();
    },
    [startAnimation],
  );

  // Initial mount & resize layout synchronization
  useEffect(() => {
    renderSlotTransforms();
    const onResize = () => renderSlotTransforms();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      detachWindowPointerListeners();
      stopAnimation();
    };
  }, [detachWindowPointerListeners, renderSlotTransforms, stopAnimation]);

  // Sync initial carousel focus when profile LP first hydrates from Supabase
  useEffect(() => {
    if (initializedMyTierRef.current === myTierIndex) return;
    initializedMyTierRef.current = myTierIndex;
    const delta = shortestCircularDiff(myTierIndex, posRef.current, CARD_COUNT);
    setIsFlipped(false);
    snapToIntegerTarget(Math.round(posRef.current + delta));
  }, [myTierIndex, snapToIntegerTarget]);

  // Explicit smooth return when user taps the top-left HUD profile pill
  useEffect(() => {
    if (returnToMyTierNonce <= 0) return;
    detachWindowPointerListeners();
    pointerStateRef.current.active = false;
    pointerStateRef.current.pointerId = null;
    pointerStateRef.current.isDragging = false;
    primeAudioOnGesture();
    const delta = shortestCircularDiff(myTierIndex, posRef.current, CARD_COUNT);
    setIsFlipped(false);
    snapToIntegerTarget(Math.round(posRef.current + delta));
  }, [detachWindowPointerListeners, returnToMyTierNonce, myTierIndex, snapToIntegerTarget]);

  const rotateBySteps = useCallback(
    (deltaSteps: number, explicitBase?: number) => {
      primeAudioOnGesture();
      const base =
        explicitBase !== undefined
          ? Math.round(explicitBase)
          : snapTargetRef.current !== null
            ? Math.round(snapTargetRef.current)
            : Math.round(posRef.current);
      setIsFlipped(false);
      snapToIntegerTarget(base + deltaSteps);
    },
    [snapToIntegerTarget],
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

  const applyPointerMove = useCallback(
    (clientX: number, clientY: number, eventStamp?: number) => {
      const ps = pointerStateRef.current;
      if (!ps.active) return;
      if (
        eventStamp !== undefined &&
        eventStamp === ps.lastMoveStamp &&
        clientX === ps.lastX &&
        clientY === ps.lastY
      ) {
        return;
      }
      if (eventStamp !== undefined) {
        ps.lastMoveStamp = eventStamp;
      }

      const now = performance.now();
      const dx = clientX - ps.lastX;
      const dyStep = clientY - ps.lastY;
      const totalDx = clientX - ps.startX;
      const totalDy = clientY - ps.startY;

      ps.totalTravel += Math.hypot(dx, dyStep);
      const directDist = Math.hypot(totalDx, totalDy);
      if (directDist > ps.totalTravel) {
        ps.totalTravel = directDist;
      }

      let justStartedDragging = false;
      if (!ps.isDragging && (Math.abs(totalDx) >= DRAG_START_PX || ps.totalTravel >= TAP_THRESHOLD_PX)) {
        ps.isDragging = true;
        justStartedDragging = true;
      }

      if (ps.isDragging) {
        const stageWidth = stageRef.current?.clientWidth ?? 360;
        const pxPerCard = Math.max(105, Math.min(148, stageWidth * 0.36));
        const deltaPos = -dx / pxPerCard;
        const prevPos = posRef.current;
        posRef.current += deltaPos;

        if (justStartedDragging) {
          // Anchor velocity window cleanly when movement actually starts (immune to press-and-hold delay)
          const anchorTime = Math.max(ps.lastTime, now - 16);
          ps.samples = [
            { x: ps.lastX, pos: prevPos, t: anchorTime },
            { x: clientX, pos: posRef.current, t: now },
          ];
        } else {
          ps.samples.push({ x: clientX, pos: posRef.current, t: now });
          const cutoff = now - VELOCITY_WINDOW_MS;
          while (ps.samples.length > 2 && ps.samples[0].t < cutoff) {
            ps.samples.shift();
          }
        }

        const dt = Math.max(4, now - ps.lastTime);
        syncCrossedSlot(Math.abs(deltaPos) / dt, true);
        renderSlotTransforms();
      }

      ps.lastX = clientX;
      ps.lastY = clientY;
      ps.lastTime = now;
    },
    [renderSlotTransforms, syncCrossedSlot],
  );

  const finalizePointerGesture = useCallback(
    (endX: number, endY: number, cancelled: boolean) => {
      const ps = pointerStateRef.current;
      if (!ps.active) return;

      const activePointerId = ps.pointerId;
      ps.active = false;
      ps.pointerId = null;
      detachWindowPointerListeners();

      const stageEl = stageRef.current;
      if (stageEl && activePointerId !== null) {
        try {
          if (stageEl.hasPointerCapture?.(activePointerId)) {
            stageEl.releasePointerCapture(activePointerId);
          }
        } catch {
          // ignore release errors on synthetic/lost capture
        }
      }

      const finalX = Number.isFinite(endX) ? endX : ps.lastX;
      const finalY = Number.isFinite(endY) ? endY : ps.lastY;
      const totalDistance = Math.max(
        ps.totalTravel,
        Math.hypot(finalX - ps.startX, finalY - ps.startY),
      );
      const clickedSlot = ps.clickedSlotIndex;
      const wasDragging = ps.isDragging;
      const baseSlotIndex = ps.baseSlotIndex;
      const samples = ps.samples;
      const lastMoveTime = ps.lastTime;
      const startX = ps.startX;

      ps.isDragging = false;
      ps.clickedSlotIndex = null;
      ps.samples = [];

      // 1. Clean Tap (< 8px total movement & not dragged & not cancelled)
      if (!cancelled && !wasDragging && totalDistance < TAP_THRESHOLD_PX) {
        primeAudioOnGesture();
        const resolvedSlot =
          clickedSlot !== null ? clickedSlot : resolveSlotAtPoint(finalX, finalY, null);

        if (resolvedSlot !== null) {
          const visualDiff = shortestCircularDiff(resolvedSlot, posRef.current, CARD_COUNT);
          if (Math.abs(visualDiff) >= SIDE_CARD_VISUAL_DIFF_THRESHOLD) {
            // Side card tapped: smoothly rotate -1 (left) or +1 (right)
            const sideDir = visualDiff > 0 ? 1 : -1;
            rotateBySteps(sideDir, baseSlotIndex);
            return;
          }

          // Center card tapped: keep card cleanly centered on integer slot + toggle 180° flip
          if (Math.abs(posRef.current - Math.round(posRef.current)) > 0.001) {
            snapToIntegerTarget(Math.round(posRef.current));
          }
          handleToggleFlip();
          return;
        }

        // Tapped empty margin while mid-animation -> always snap cleanly to nearest integer
        if (Math.abs(posRef.current - Math.round(posRef.current)) > 0.001) {
          snapToIntegerTarget(Math.round(posRef.current));
        }
        return;
      }

      // 2. Drag / Swipe / Cancelled gesture -> ALWAYS resolve to an exact integer slot
      const now = performance.now();
      let recentVelPx = 0; // px per ms
      let recentVelPos = 0; // cards per ms
      if (!cancelled && now - lastMoveTime <= VELOCITY_STALE_MS && samples.length >= 2) {
        const oldest = samples[0];
        const newest = samples[samples.length - 1];
        const spanMs = newest.t - oldest.t;
        if (spanMs >= 8) {
          recentVelPx = (newest.x - oldest.x) / spanMs;
          recentVelPos = (newest.pos - oldest.pos) / spanMs;
        }
      }

      const stageWidth = stageEl?.clientWidth ?? 360;
      const cardWidth = slotRefs.current[0]?.offsetWidth || (stageWidth < 400 ? 118 : 132);
      const distanceThresholdPx = cardWidth * DISTANCE_SNAP_RATIO; // ~17% of card width
      const netDx = finalX - startX;
      const velMagPx = Math.abs(recentVelPx);
      const velDir = recentVelPx < 0 ? 1 : recentVelPx > 0 ? -1 : 0;
      const dragDir = netDx < 0 ? 1 : netDx > 0 ? -1 : 0;

      let targetInt = Math.round(posRef.current);

      if (!cancelled && (wasDragging || Math.abs(netDx) >= distanceThresholdPx)) {
        const alreadyCrossedSlot = Math.round(posRef.current) !== baseSlotIndex;

        if (velMagPx >= HARD_FLICK_VEL_PX_PER_MS && velDir !== 0) {
          // Fast flick: crisp multi-card inertial spin clamped to max 3 cards
          const projectedCards = Math.max(
            -3,
            Math.min(3, Math.round(recentVelPos * (reducedMotionRef.current ? 70 : 185))),
          );
          const minStep = velDir;
          const stepCount =
            projectedCards === 0 || Math.sign(projectedCards) !== velDir
              ? minStep
              : projectedCards;
          targetInt = alreadyCrossedSlot
            ? Math.round(posRef.current) + (Math.sign(stepCount) === velDir ? stepCount : velDir)
            : baseSlotIndex + stepCount;
          // Clamp total jump from current pos to at most 3 cards so animation stays crisp
          const maxDelta = 3;
          const deltaFromNow = targetInt - Math.round(posRef.current);
          if (Math.abs(deltaFromNow) > maxDelta) {
            targetInt = Math.round(posRef.current) + Math.sign(deltaFromNow) * maxDelta;
          }
        } else if (!alreadyCrossedSlot) {
          // Within +/-0.5 cards of base: advance +/-1 on light flick OR >=17% card-width drag
          if (velMagPx >= FLICK_VEL_PX_PER_MS && velDir !== 0) {
            targetInt = baseSlotIndex + velDir;
          } else if (Math.abs(netDx) >= distanceThresholdPx && dragDir !== 0) {
            targetInt = baseSlotIndex + dragDir;
          } else {
            targetInt = baseSlotIndex;
          }
        } else {
          // Already dragged past 0.5 cards: nudge one more if still flicking briskly in same direction
          const crossedDir = Math.sign(posRef.current - baseSlotIndex);
          if (velMagPx >= FLICK_VEL_PX_PER_MS * 1.4 && velDir === crossedDir) {
            targetInt = Math.round(posRef.current + velDir * 0.35);
          } else {
            targetInt = Math.round(posRef.current);
          }
        }
      }

      snapToIntegerTarget(targetInt);
    },
    [
      detachWindowPointerListeners,
      handleToggleFlip,
      resolveSlotAtPoint,
      rotateBySteps,
      snapToIntegerTarget,
    ],
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    primeAudioOnGesture();

    // If a stale gesture somehow lingered, finalize cleanly first
    if (pointerStateRef.current.active) {
      finalizePointerGesture(e.clientX, e.clientY, true);
    }

    // Cancel any running RAF before starting the new gesture
    stopAnimation();

    const baseSlotIndex =
      snapTargetRef.current !== null
        ? Math.round(snapTargetRef.current)
        : Math.round(posRef.current);
    const clickedSlotIndex = resolveSlotAtPoint(e.clientX, e.clientY, e.target);

    snapTargetRef.current = null;
    const now = performance.now();
    const pointerId = e.pointerId;

    pointerStateRef.current = {
      active: true,
      pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      lastTime: now,
      lastMoveStamp: -1,
      totalTravel: 0,
      isDragging: false,
      dragStartPos: posRef.current,
      baseSlotIndex,
      clickedSlotIndex,
      samples: [{ x: e.clientX, pos: posRef.current, t: now }],
    };

    try {
      e.currentTarget.setPointerCapture(pointerId);
    } catch {
      // Ignore synthetic events where pointer capture is unavailable
    }

    // Attach window-level safety listeners so drag ALWAYS terminates & snaps even on leave/blur/lost capture
    const onWinMove = (ev: PointerEvent) => {
      if (pointerStateRef.current.pointerId !== ev.pointerId) return;
      applyPointerMove(ev.clientX, ev.clientY, ev.timeStamp);
    };
    const onWinUp = (ev: PointerEvent) => {
      if (pointerStateRef.current.pointerId !== ev.pointerId) return;
      finalizePointerGesture(ev.clientX, ev.clientY, false);
    };
    const onWinCancel = (ev: PointerEvent) => {
      if (pointerStateRef.current.pointerId !== ev.pointerId) return;
      finalizePointerGesture(ev.clientX, ev.clientY, true);
    };
    const onWinBlur = () => {
      if (!pointerStateRef.current.active) return;
      finalizePointerGesture(pointerStateRef.current.lastX, pointerStateRef.current.lastY, true);
    };

    window.addEventListener('pointermove', onWinMove, { passive: true });
    window.addEventListener('pointerup', onWinUp);
    window.addEventListener('pointercancel', onWinCancel);
    window.addEventListener('blur', onWinBlur);
    windowListenersCleanupRef.current = () => {
      window.removeEventListener('pointermove', onWinMove);
      window.removeEventListener('pointerup', onWinUp);
      window.removeEventListener('pointercancel', onWinCancel);
      window.removeEventListener('blur', onWinBlur);
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const ps = pointerStateRef.current;
    if (!ps.active || ps.pointerId !== e.pointerId) return;
    applyPointerMove(e.clientX, e.clientY, e.timeStamp);
  };

  const handleLostPointerCapture = (e: React.PointerEvent<HTMLDivElement>) => {
    const ps = pointerStateRef.current;
    if (!ps.active || ps.pointerId !== e.pointerId) return;
    finalizePointerGesture(e.clientX, e.clientY, true);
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
        onPointerUp={(e) => finalizePointerGesture(e.clientX, e.clientY, false)}
        onPointerCancel={(e) => finalizePointerGesture(e.clientX, e.clientY, true)}
        onLostPointerCapture={handleLostPointerCapture}
        onDragStart={(e) => e.preventDefault()}
        onKeyDown={handleStageKeyDown}
        className="tier-carousel-stage lobby-carousel-stage select-none relative w-full flex-1 min-h-0 max-h-[214px] sm:max-h-[238px] h-[214px] sm:h-[238px] flex items-center justify-center outline-none focus-visible:ring-1 focus-visible:ring-emerald-400/50 rounded-2xl cursor-grab active:cursor-grabbing"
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

        <div className="lobby-carousel-orbit pointer-events-none relative w-full h-full [transform-style:preserve-3d]">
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
              className="card-slot cursor-pointer w-[118px] h-[165px] sm:w-[132px] sm:h-[185px] aspect-[5/7]"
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
