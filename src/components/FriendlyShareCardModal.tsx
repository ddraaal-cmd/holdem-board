import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Download, Share2, Sparkles, X } from 'lucide-react';
import type { Player, Room, SessionAward, SessionAwardId } from '../types/game';

interface FriendlyShareCardModalProps {
  isOpen: boolean;
  room: Room;
  rankedPlayers: Player[];
  awards: SessionAward[];
  onClose: () => void;
}

const CANVAS_W = 900;
const CANVAS_H = 1200;

interface AwardCanvasStyle {
  symbol: string;
  accent: string;
  bgStart: string;
  bgEnd: string;
  border: string;
}

const AWARD_CANVAS_STYLES: Record<SessionAwardId, AwardCanvasStyle> = {
  bluff_king: {
    symbol: '🎭',
    accent: '#c084fc',
    bgStart: '#231338',
    bgEnd: '#101827',
    border: 'rgba(192, 132, 252, 0.55)',
  },
  badbeat_king: {
    symbol: '💔',
    accent: '#fb7185',
    bgStart: '#36111f',
    bgEnd: '#121724',
    border: 'rgba(251, 113, 133, 0.55)',
  },
  hero_call_king: {
    symbol: '👁',
    accent: '#38bdf8',
    bgStart: '#0d2638',
    bgEnd: '#0f172a',
    border: 'rgba(56, 189, 248, 0.55)',
  },
  god_intuition: {
    symbol: '🛡',
    accent: '#818cf8',
    bgStart: '#181a3e',
    bgEnd: '#0f172a',
    border: 'rgba(129, 140, 248, 0.55)',
  },
  human_phoenix: {
    symbol: '🔥',
    accent: '#fbbf24',
    bgStart: '#3a1f0b',
    bgEnd: '#141724',
    border: 'rgba(251, 191, 36, 0.6)',
  },
  seven_two_maniac: {
    symbol: '🃏',
    accent: '#f472b6',
    bgStart: '#36122c',
    bgEnd: '#111827',
    border: 'rgba(244, 114, 182, 0.55)',
  },
  table_reaper: {
    symbol: '🎯',
    accent: '#f87171',
    bgStart: '#341316',
    bgEnd: '#111827',
    border: 'rgba(248, 113, 113, 0.55)',
  },
  allin_beast: {
    symbol: '⚔',
    accent: '#34d399',
    bgStart: '#0c2d25',
    bgEnd: '#0f172a',
    border: 'rgba(52, 211, 153, 0.55)',
  },
  chip_predator: {
    symbol: '🏆',
    accent: '#fbbf24',
    bgStart: '#2f230a',
    bgEnd: '#0d221d',
    border: 'rgba(251, 191, 36, 0.6)',
  },
};

function getKstDateStrings(nowMs: number = Date.now()): { display: string; fileStamp: string } {
  const kst = new Date(nowMs + 9 * 60 * 60 * 1000);
  const y = kst.getUTCFullYear();
  const m = String(kst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(kst.getUTCDate()).padStart(2, '0');
  return {
    display: `${y}.${m}.${d}`,
    fileStamp: `${y}${m}${d}`,
  };
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let cut = text;
  while (cut.length > 1 && ctx.measureText(`${cut}…`).width > maxWidth) {
    cut = cut.slice(0, -1);
  }
  return `${cut}…`;
}

function renderShareCardCanvas(
  canvas: HTMLCanvasElement,
  room: Room,
  rankedPlayers: Player[],
  awards: SessionAward[],
  dateDisplay: string,
) {
  canvas.width = CANVAS_W;
  canvas.height = CANVAS_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const fontStack =
    '"Pretendard", "Apple SD Gothic Neo", "Noto Sans KR", "Malgun Gothic", system-ui, sans-serif';

  // 1. Rich Dark Poker Felt Background
  const bgGrad = ctx.createRadialGradient(
    CANVAS_W * 0.5,
    180,
    40,
    CANVAS_W * 0.5,
    CANVAS_H * 0.5,
    920,
  );
  bgGrad.addColorStop(0, '#0f3c2f');
  bgGrad.addColorStop(0.45, '#081b25');
  bgGrad.addColorStop(1, '#040a11');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);

  // Subtle decorative background spade watermarks
  ctx.save();
  ctx.fillStyle = 'rgba(251, 191, 36, 0.035)';
  ctx.font = `900 220px ${fontStack}`;
  ctx.textAlign = 'center';
  ctx.fillText('♠', CANVAS_W - 115, 220);
  ctx.fillStyle = 'rgba(52, 211, 153, 0.03)';
  ctx.fillText('♦', 115, CANVAS_H - 120);
  ctx.restore();

  // Outer & inner luxury gold borders
  const borderGrad = ctx.createLinearGradient(0, 0, CANVAS_W, CANVAS_H);
  borderGrad.addColorStop(0, 'rgba(251, 191, 36, 0.72)');
  borderGrad.addColorStop(0.5, 'rgba(52, 211, 153, 0.45)');
  borderGrad.addColorStop(1, 'rgba(251, 191, 36, 0.72)');

  drawRoundedRect(ctx, 22, 22, CANVAS_W - 44, CANVAS_H - 44, 34);
  ctx.lineWidth = 3;
  ctx.strokeStyle = borderGrad;
  ctx.stroke();

  drawRoundedRect(ctx, 34, 34, CANVAS_W - 68, CANVAS_H - 68, 26);
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(251, 191, 36, 0.18)';
  ctx.stroke();

  // 2. Top Header: POCKET ARENA + 친선전 세션 리포트 + Date
  // Spade Logo Emblem Box
  drawRoundedRect(ctx, 56, 62, 68, 68, 18);
  const logoGrad = ctx.createLinearGradient(56, 62, 124, 130);
  logoGrad.addColorStop(0, '#0d4a3a');
  logoGrad.addColorStop(1, '#091521');
  ctx.fillStyle = logoGrad;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(251, 191, 36, 0.65)';
  ctx.stroke();

  ctx.fillStyle = '#fbbf24';
  ctx.font = `900 38px ${fontStack}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('♠', 90, 98);

  // Brand Title
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#f8fafc';
  ctx.font = `900 34px ${fontStack}`;
  ctx.fillText('POCKET ARENA', 142, 95);

  ctx.fillStyle = '#fbbf24';
  ctx.font = `700 17px ${fontStack}`;
  ctx.fillText('포켓 아레나  ·  친선전 세션 리포트', 142, 123);

  // Right: Date & Hand Count Pill
  drawRoundedRect(ctx, CANVAS_W - 238, 66, 182, 58, 16);
  ctx.fillStyle = 'rgba(15, 23, 42, 0.78)';
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = 'rgba(52, 211, 153, 0.35)';
  ctx.stroke();

  ctx.textAlign = 'right';
  ctx.fillStyle = '#e2e8f0';
  ctx.font = `800 20px ${fontStack}`;
  ctx.fillText(dateDisplay, CANVAS_W - 72, 92);

  ctx.fillStyle = '#6ee7b7';
  ctx.font = `700 15px ${fontStack}`;
  ctx.fillText(`총 ${room.hand_number}핸드 완주`, CANVAS_W - 72, 114);

  // Header Divider
  const divGrad = ctx.createLinearGradient(56, 0, CANVAS_W - 56, 0);
  divGrad.addColorStop(0, 'rgba(251, 191, 36, 0)');
  divGrad.addColorStop(0.5, 'rgba(251, 191, 36, 0.55)');
  divGrad.addColorStop(1, 'rgba(251, 191, 36, 0)');
  ctx.fillStyle = divGrad;
  ctx.fillRect(56, 152, CANVAS_W - 112, 2);

  // 3. Upper-Center: Final Standings (1st Gold Crown Hero + 2nd..Nth)
  ctx.textAlign = 'left';
  ctx.fillStyle = '#fbbf24';
  ctx.font = `800 15px ${fontStack}`;
  ctx.fillText('FINAL STANDINGS', 56, 188);

  ctx.fillStyle = '#f8fafc';
  ctx.font = `900 26px ${fontStack}`;
  ctx.fillText('최종 순위표', 56, 222);

  const visiblePlayers = rankedPlayers.slice(0, 6);
  const champion = visiblePlayers[0];
  const runnersUp = visiblePlayers.slice(1);

  let standingsBottomY = 240;

  if (champion) {
    const heroY = 240;
    const heroH = 92;
    drawRoundedRect(ctx, 56, heroY, CANVAS_W - 112, heroH, 22);
    const heroGrad = ctx.createLinearGradient(56, heroY, CANVAS_W - 56, heroY + heroH);
    heroGrad.addColorStop(0, 'rgba(180, 115, 16, 0.42)');
    heroGrad.addColorStop(0.55, 'rgba(16, 65, 50, 0.72)');
    heroGrad.addColorStop(1, 'rgba(15, 23, 42, 0.85)');
    ctx.fillStyle = heroGrad;
    ctx.fill();
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.8)';
    ctx.stroke();

    // Gold 1st Rank Pill
    drawRoundedRect(ctx, 76, heroY + 22, 86, 48, 14);
    ctx.fillStyle = '#fbbf24';
    ctx.fill();
    ctx.fillStyle = '#0f172a';
    ctx.font = `900 22px ${fontStack}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('👑 1위', 119, heroY + 47);

    // Champion Name
    ctx.textAlign = 'left';
    ctx.fillStyle = '#fef3c7';
    ctx.font = `900 30px ${fontStack}`;
    const champName = truncateText(
      ctx,
      champion.is_bot ? `${champion.nickname} (AI)` : champion.nickname,
      420,
    );
    ctx.fillText(champName, 182, heroY + 47);

    // Right Champion Tag
    ctx.textAlign = 'right';
    ctx.fillStyle = '#fde68a';
    ctx.font = `800 20px ${fontStack}`;
    ctx.fillText('최종 우승', CANVAS_W - 80, heroY + 38);

    ctx.fillStyle = '#6ee7b7';
    ctx.font = `700 17px ${fontStack}`;
    ctx.fillText(`${champion.chips.toLocaleString()} 칩`, CANVAS_W - 80, heroY + 65);

    standingsBottomY = heroY + heroH + 14;
  }

  // Runners-up (2nd..6th)
  const rowH = 52;
  const rowGap = 9;
  runnersUp.forEach((p, idx) => {
    const rank = p.finish_rank ?? idx + 2;
    const rowY = standingsBottomY + idx * (rowH + rowGap);

    drawRoundedRect(ctx, 56, rowY, CANVAS_W - 112, rowH, 15);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
    ctx.fill();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle =
      rank === 2
        ? 'rgba(203, 213, 225, 0.35)'
        : rank === 3
          ? 'rgba(217, 119, 6, 0.4)'
          : 'rgba(51, 65, 85, 0.65)';
    ctx.stroke();

    // Rank Badge
    drawRoundedRect(ctx, 72, rowY + 10, 68, 32, 10);
    ctx.fillStyle =
      rank === 2 ? '#cbd5e1' : rank === 3 ? '#b45309' : 'rgba(30, 41, 59, 0.95)';
    ctx.fill();

    ctx.fillStyle = rank === 2 ? '#0f172a' : rank === 3 ? '#fef3c7' : '#cbd5e1';
    ctx.font = `800 17px ${fontStack}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${rank}위`, 106, rowY + 27);

    // Nickname
    ctx.textAlign = 'left';
    ctx.fillStyle = '#f1f5f9';
    ctx.font = `800 21px ${fontStack}`;
    const displayName = truncateText(
      ctx,
      p.is_bot ? `${p.nickname} (AI)` : p.nickname,
      430,
    );
    ctx.fillText(displayName, 158, rowY + 27);

    // Right status text
    ctx.textAlign = 'right';
    ctx.fillStyle = '#94a3b8';
    ctx.font = `600 16px ${fontStack}`;
    const rightMeta =
      p.chips > 0 ? `${p.chips.toLocaleString()} 칩` : `직전 ${p.hand_start_chips.toLocaleString()} 칩`;
    ctx.fillText(rightMeta, CANVAS_W - 78, rowY + 27);
  });

  // 4. Lower-Center: Session Highlights ('오늘 이 방의 어워즈')
  const awardsSectionTop = 678;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#34d399';
  ctx.font = `800 15px ${fontStack}`;
  ctx.fillText('SESSION HIGHLIGHTS', 56, awardsSectionTop);

  ctx.fillStyle = '#f8fafc';
  ctx.font = `900 26px ${fontStack}`;
  ctx.fillText('오늘 이 방의 어워즈', 56, awardsSectionTop + 34);

  const visibleAwards = awards.slice(0, 4);
  const gridTop = awardsSectionTop + 54;
  const contentW = CANVAS_W - 112; // 788

  const drawAwardTile = (award: SessionAward, x: number, y: number, w: number, h: number) => {
    const style = AWARD_CANVAS_STYLES[award.awardId] ?? AWARD_CANVAS_STYLES.chip_predator;

    drawRoundedRect(ctx, x, y, w, h, 22);
    const tileGrad = ctx.createLinearGradient(x, y, x + w, y + h);
    tileGrad.addColorStop(0, style.bgStart);
    tileGrad.addColorStop(1, style.bgEnd);
    ctx.fillStyle = tileGrad;
    ctx.fill();
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = style.border;
    ctx.stroke();

    // Symbol Badge
    drawRoundedRect(ctx, x + 22, y + 22, 48, 48, 14);
    ctx.fillStyle = 'rgba(2, 6, 23, 0.55)';
    ctx.fill();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = style.border;
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `700 24px ${fontStack}`;
    ctx.fillStyle = style.accent;
    ctx.fillText(style.symbol, x + 46, y + 48);

    // Award Title
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = style.accent;
    ctx.font = `900 20px ${fontStack}`;
    ctx.fillText(truncateText(ctx, award.title, w - 104), x + 84, y + 52);

    // Winner Nickname
    ctx.fillStyle = '#f8fafc';
    ctx.font = `900 26px ${fontStack}`;
    const winnerLabel = award.isBot ? `${award.nickname} (AI)` : award.nickname;
    ctx.fillText(truncateText(ctx, winnerLabel, w - 44), x + 22, y + h - 54);

    // Detail Reason
    ctx.fillStyle = '#cbd5e1';
    ctx.font = `600 17px ${fontStack}`;
    ctx.fillText(truncateText(ctx, award.detail, w - 44), x + 22, y + h - 22);
  };

  if (visibleAwards.length === 1) {
    drawAwardTile(visibleAwards[0], 56, gridTop + 44, contentW, 196);
  } else if (visibleAwards.length === 2) {
    const colW = (contentW - 20) / 2;
    drawAwardTile(visibleAwards[0], 56, gridTop + 34, colW, 214);
    drawAwardTile(visibleAwards[1], 56 + colW + 20, gridTop + 34, colW, 214);
  } else if (visibleAwards.length === 3) {
    const colW = (contentW - 20) / 2;
    const tileH = 166;
    drawAwardTile(visibleAwards[0], 56, gridTop, colW, tileH);
    drawAwardTile(visibleAwards[1], 56 + colW + 20, gridTop, colW, tileH);
    drawAwardTile(visibleAwards[2], 56 + (contentW - colW) / 2, gridTop + tileH + 18, colW, tileH);
  } else if (visibleAwards.length >= 4) {
    const colW = (contentW - 20) / 2;
    const tileH = 166;
    drawAwardTile(visibleAwards[0], 56, gridTop, colW, tileH);
    drawAwardTile(visibleAwards[1], 56 + colW + 20, gridTop, colW, tileH);
    drawAwardTile(visibleAwards[2], 56, gridTop + tileH + 18, colW, tileH);
    drawAwardTile(visibleAwards[3], 56 + colW + 20, gridTop + tileH + 18, colW, tileH);
  }

  // 5. Footer Signature
  ctx.fillStyle = divGrad;
  ctx.fillRect(56, CANVAS_H - 92, CANVAS_W - 112, 1.5);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `700 18px ${fontStack}`;
  ctx.fillStyle = '#94a3b8';
  ctx.fillText('무료·무광고 모바일 웹 홀덤  ·  ', CANVAS_W / 2 - 76, CANVAS_H - 58);

  ctx.font = `900 19px ${fontStack}`;
  ctx.fillStyle = '#fbbf24';
  ctx.fillText('POCKET ARENA', CANVAS_W / 2 + 124, CANVAS_H - 58);
}

export function FriendlyShareCardModal({
  isOpen,
  room,
  rankedPlayers,
  awards,
  onClose,
}: FriendlyShareCardModalProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const dateInfo = useMemo(() => getKstDateStrings(), [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    setToastMsg(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    renderShareCardCanvas(canvas, room, rankedPlayers, awards, dateInfo.display);
    setPreviewUrl(canvas.toDataURL('image/png'));
  }, [isOpen, room, rankedPlayers, awards, dateInfo.display]);

  if (!isOpen) return null;

  const filename = `pocket-arena-${dateInfo.fileStamp}.png`;

  const triggerDownload = (blob: Blob) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setToastMsg('이미지가 저장되었습니다! 단톡방에 바로 공유해 보세요.');
  };

  const getCanvasBlob = (): Promise<Blob | null> =>
    new Promise((resolve) => {
      const canvas = canvasRef.current;
      if (!canvas) {
        resolve(null);
        return;
      }
      canvas.toBlob((blob) => resolve(blob), 'image/png');
    });

  const handleNativeShare = async () => {
    setIsProcessing(true);
    setToastMsg(null);
    try {
      const blob = await getCanvasBlob();
      if (!blob) return;

      const file = new File([blob], filename, { type: 'image/png' });
      const canUseWebShare =
        typeof navigator !== 'undefined' &&
        typeof navigator.share === 'function' &&
        typeof navigator.canShare === 'function' &&
        navigator.canShare({ files: [file] });

      if (canUseWebShare) {
        try {
          await navigator.share({
            files: [file],
            title: '포켓 아레나 친선전 결과',
          });
          setToastMsg('공유를 완료했습니다!');
        } catch (err) {
          // Silently ignore user cancellation (AbortError)
          if (err instanceof Error && err.name === 'AbortError') {
            return;
          }
          // Fallback to download if Web Share throws unexpectedly
          triggerDownload(blob);
        }
      } else {
        triggerDownload(blob);
      }
    } finally {
      setIsProcessing(false);
    }
  };

  const handleSaveImage = async () => {
    setIsProcessing(true);
    setToastMsg(null);
    try {
      const blob = await getCanvasBlob();
      if (!blob) return;
      triggerDownload(blob);
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/85 backdrop-blur-sm sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="friendly-share-card-title"
    >
      <div
        className="w-full max-w-md max-h-[94dvh] rounded-t-3xl sm:rounded-3xl bg-[#091521] border-t sm:border border-amber-400/50 shadow-2xl shadow-black/90 flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="shrink-0 px-4 pt-4 pb-3 border-b border-slate-800/90 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-8 h-8 rounded-xl bg-amber-400/15 border border-amber-400/45 flex items-center justify-center shrink-0">
              <Sparkles className="w-4 h-4 text-amber-300" />
            </span>
            <div className="min-w-0">
              <h2
                id="friendly-share-card-title"
                className="text-sm sm:text-base font-black text-slate-50 truncate"
              >
                단톡방 공유 카드
              </h2>
              <p className="text-[11px] text-slate-400">친선전 세션 리포트 PNG 미리보기</p>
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

        {/* Hidden Offscreen High-Res Canvas */}
        <canvas ref={canvasRef} className="hidden" aria-hidden="true" />

        {/* Live Preview Image */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-3 flex flex-col items-center gap-2.5">
          {previewUrl && (
            <img
              src={previewUrl}
              alt="포켓 아레나 친선전 결과 공유 카드"
              className="w-full max-w-[300px] sm:max-w-[320px] aspect-[3/4] rounded-2xl border border-amber-400/35 shadow-2xl shadow-black/70 object-contain bg-slate-950"
            />
          )}

          {toastMsg && (
            <div className="w-full rounded-xl bg-emerald-950/85 border border-emerald-400/50 px-3 py-2 text-xs font-bold text-emerald-200 flex items-center justify-center gap-1.5 text-center">
              <Check className="w-3.5 h-3.5 text-emerald-300 shrink-0" />
              <span>{toastMsg}</span>
            </div>
          )}
        </div>

        {/* Bottom Share & Download Actions (Safe-Zone Aware) */}
        <div className="shrink-0 px-4 pt-2.5 pb-[calc(3.75rem+env(safe-area-inset-bottom))] sm:pb-4 border-t border-slate-800/80 bg-slate-950/90 grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={isProcessing}
            onClick={() => void handleNativeShare()}
            className="min-h-[46px] px-3 py-2.5 rounded-2xl bg-gradient-to-r from-amber-500 to-amber-400 hover:from-amber-400 hover:to-amber-300 text-slate-950 font-black text-xs sm:text-sm flex items-center justify-center gap-1.5 shadow-lg shadow-amber-950/50 active:scale-[0.98] disabled:opacity-50 touch-manipulation transition"
          >
            <Share2 className="w-4 h-4 shrink-0" />
            <span>카톡 · SNS 공유하기</span>
          </button>

          <button
            type="button"
            disabled={isProcessing}
            onClick={() => void handleSaveImage()}
            className="min-h-[46px] px-3 py-2.5 rounded-2xl bg-slate-800 hover:bg-slate-700 border border-slate-600/80 text-slate-100 font-bold text-xs sm:text-sm flex items-center justify-center gap-1.5 active:scale-[0.98] disabled:opacity-50 touch-manipulation transition"
          >
            <Download className="w-4 h-4 shrink-0" />
            <span>이미지 저장</span>
          </button>
        </div>
      </div>
    </div>
  );
}
