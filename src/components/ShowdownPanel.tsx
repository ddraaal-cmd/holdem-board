import { useState } from 'react';
import { Check, Trophy } from 'lucide-react';
import type { Player, Room } from '../types/game';

interface ShowdownPanelProps {
  room: Room;
  players: Player[];
  isHost: boolean;
  isBusy: boolean;
  onResolveShowdown: (winnerIds: string[]) => Promise<void>;
}

export function ShowdownPanel({
  room,
  players,
  isHost,
  isBusy,
  onResolveShowdown,
}: ShowdownPanelProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const contenders = players.filter((p) => !p.is_eliminated && !p.is_folded);

  const toggleWinner = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  if (!isHost) {
    return (
      <div className="rounded-xl arena-inset border-[#D4B982]/35 p-3.5 text-center space-y-1">
        <div className="flex items-center justify-center gap-1.5 text-[#D4B982] font-extrabold text-sm">
          <Trophy className="w-4 h-4" />
          쇼다운 진행 중
        </div>
        <p className="text-xs text-slate-300">
          방장이 실제 카드를 확인하고 승자를 선택하면 팟({room.pot.toLocaleString()})이 분배됩니다.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between px-1">
        <div className="flex items-center gap-1.5 text-xs font-extrabold text-[#D4B982]">
          <Trophy className="w-4 h-4" />
          쇼다운 승자 선택 (동점 시 복수 선택)
        </div>
        <span className="text-xs font-mono font-bold text-emerald-300 tabular-nums">
          팟 {room.pot.toLocaleString()}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-2 max-h-40 overflow-y-auto">
        {contenders.map((p) => {
          const isSelected = selectedIds.includes(p.id);
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => toggleWinner(p.id)}
              className={`min-h-[46px] flex items-center justify-between px-3 py-2 rounded-xl border text-left transition active:scale-[0.98] touch-manipulation ${
                isSelected
                  ? 'bg-emerald-500/18 border-emerald-400/55 text-emerald-100'
                  : 'bg-[#081a20]/85 border-white/10 text-slate-200 hover:border-white/20'
              }`}
            >
              <div className="min-w-0">
                <div className="text-sm font-bold truncate">{p.nickname}</div>
                <div className="text-[11px] font-mono text-slate-400 tabular-nums">
                  칩 {p.chips.toLocaleString()}
                </div>
              </div>
              <span
                className={`w-5 h-5 rounded-md flex items-center justify-center shrink-0 border ${
                  isSelected
                    ? 'bg-emerald-400 border-emerald-300 text-[#041510]'
                    : 'border-white/20 bg-white/[0.04]'
                }`}
              >
                {isSelected && <Check className="w-3.5 h-3.5 stroke-[3]" />}
              </span>
            </button>
          );
        })}
      </div>

      <button
        type="button"
        disabled={isBusy || selectedIds.length === 0}
        onClick={() => onResolveShowdown(selectedIds)}
        className="w-full min-h-[48px] py-3 rounded-xl arena-cta-emerald font-black text-sm sm:text-base disabled:opacity-40 touch-manipulation transition"
      >
        {isBusy
          ? '팟 분배 중...'
          : selectedIds.length > 1
            ? `공동 승자 ${selectedIds.length}명에게 팟 분배`
            : '승자 확정 및 다음 핸드 진행'}
      </button>
    </div>
  );
}
