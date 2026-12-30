import { formatHoleCardsDisplay } from './scoring.ts';
import type {
  GodEyeAiHighlight,
  GodEyeAiJson,
  GodEyeFallbackReason,
  GodEyeFactsJson,
  GodEyeHighlightFact,
} from './types.ts';

function formatStreetKo(street: string | null): string {
  switch (street) {
    case 'preflop':
      return '첫 베팅 단계';
    case 'flop':
      return '플랍(카드 3장 공개)';
    case 'turn':
      return '턴(4번째 카드)';
    case 'river':
      return '리버(마지막 카드)';
    default:
      return '승부처';
  }
}

function buildSingleFallbackHighlight(h: GodEyeHighlightFact): GodEyeAiHighlight {
  const heroName = h.hero.nickname;
  const villainName = h.villain?.nickname ?? '상대';
  const heroCards = formatHoleCardsDisplay(h.hero.hole_cards);
  const villainCards = h.villain ? formatHoleCardsDisplay(h.villain.hole_cards) : '';
  const heroHandLabel = h.hero.final_hand_name ? `(${h.hero.final_hand_name})` : '';
  const villainHandLabel = h.villain?.final_hand_name ? `(${h.villain.final_hand_name})` : '';
  const potText = `${h.pot_size.toLocaleString()}칩(${h.pot_in_bb}BB)`;
  const foldStreetText = formatStreetKo(h.villain?.folded_street ?? null);

  switch (h.category_code) {
    case 'BLUFF_SHOCK':
      return {
        highlight_id: h.highlight_id,
        witty_title: `${heroName}의 배짱 뻥카 승부`,
        spoiler_teaser: `${potText} 판돈을 끝까지 밀어붙인 ${heroName}, 과연 진짜 좋은 패였을까?`,
        commentary: `${h.hand_no}핸드에서 ${heroName}이(가) ${potText} 규모로 과감히 압박해 ${villainName}의 폴드를 끌어냈습니다. 숨겨진 패를 열어 보니 ${heroName}은 ${heroCards}${heroHandLabel}였고${
          villainCards ? `, ${foldStreetText}에서 물러선 ${villainName}의 패는 ${villainCards}${villainHandLabel}였습니다.` : '습니다.'
        } 끝까지 흔들리지 않은 배짱이 그대로 판을 가져왔네요!`,
        mvp_reaction: '강심장 뻥카 대성공',
      };

    case 'HERO_FOLD':
      return {
        highlight_id: h.highlight_id,
        witty_title: `${villainName}, 눈물의 큰 패 접기`,
        spoiler_teaser: `${foldStreetText}에서 한참 고민하다 패를 덮은 ${villainName}, 대체 뭘 버린 걸까?`,
        commentary: `${h.hand_no}핸드 ${potText} 승부에서 ${villainName}이(가) ${foldStreetText}에 결국 카드를 내려놓았습니다. 덮어 둔 패를 뒤집어 보니 ${villainCards}${villainHandLabel}였고, ${heroName}은 ${heroCards}${heroHandLabel}로 팟을 가져갔습니다. 이 선택이 신의 한 수였을지 아쉬운 후퇴였을지 두고두고 이야기 나올 장면이네요!`,
        mvp_reaction: '이걸 참고 눕네',
      };

    case 'ICE_HEART_SNIPE':
      return {
        highlight_id: h.highlight_id,
        witty_title: `❄️ ${heroName}의 얼음심장 저격`,
        spoiler_teaser: `세 판 연속 꾹 참고 기다리던 ${heroName}, 마침내 방아쇠를 당겼다!`,
        commentary: `${h.hand_no}핸드에서 세 판 연속 침착하게 패를 버리며 기회를 엿보던 ${heroName}이(가) ${heroCards}${heroHandLabel}로 ${potText} 팟을 정확히 낚아챘습니다.${
          villainCards ? ` 맞섰던 ${villainName}의 패는 ${villainCards}${villainHandLabel}였네요.` : ''
        } 인내심이 폭발한 교과서 같은 한 방이었습니다!`,
        mvp_reaction: '냉혈 저격 성공',
      };

    case 'ALLIN_CLASH':
      return {
        highlight_id: h.highlight_id,
        witty_title: `${potText} 정면 올인 충돌`,
        spoiler_teaser: `전부 걸고 부딪힌 ${h.hand_no}핸드! 테이블 분위기가 한순간에 뒤집혔다.`,
        commentary: `${h.hand_no}핸드에서 모든 칩을 쏟아부은 ${potText} 대형 올인 승부가 터졌습니다. ${heroName}의 ${heroCards}${heroHandLabel}이(가)${
          villainCards ? ` ${villainName}의 ${villainCards}${villainHandLabel}을(를) 제압하며` : ''
        } 칩을 쓸어 담았고, 이 한 판이 전체 순위 판도를 크게 갈라놓았습니다!`,
        mvp_reaction: '올인 정면 돌파',
      };

    case 'COOLER_REVERSAL':
      return {
        highlight_id: h.highlight_id,
        witty_title: `끝까지 알 수 없던 대역전 쇼다운`,
        spoiler_teaser: `마지막 카드 한 장에 운명이 갈린 ${potText} 명승부!`,
        commentary: `${h.hand_no}핸드 ${potText} 쇼다운에서 양쪽 모두 만만치 않은 패로 정면 충돌했습니다. ${heroName}이(가) ${heroCards}${heroHandLabel}로 웃었고${
          villainCards ? `, ${villainName}은 ${villainCards}${villainHandLabel}로 아쉽게 고개를 숙였습니다.` : '습니다.'
        } 누구도 쉽게 접을 수 없었던 드라마틱한 한 판이었네요!`,
        mvp_reaction: '리버 드라마 작렬',
      };

    case 'BIG_POT':
    default:
      return {
        highlight_id: h.highlight_id,
        witty_title: `${h.hand_no}핸드 ${potText} 빅팟 승부`,
        spoiler_teaser: `테이블에서 가장 뜨거운 판돈이 쌓였던 순간, 승자의 패는 무엇이었을까?`,
        commentary: `${h.hand_no}핸드에서 ${potText} 규모의 큰 팟이 형성되며 치열한 눈치 싸움이 벌어졌습니다. 결국 ${heroName}이(가) ${heroCards}${heroHandLabel}로 승리를 챙겼고${
          villainCards ? `, 맞붙었던 ${villainName}의 패는 ${villainCards}${villainHandLabel}였습니다.` : '습니다.'
        } 경기 흐름을 바꾼 핵심 승부처였네요!`,
        mvp_reaction: '승부처 장악 완료',
      };
  }
}

/**
 * Deterministic rule-based fallback commentary matching the exact Gemini `ai_json`
 * schema 1:1 (zero jargon, strict fact fidelity, spoiler-free teasers).
 */
export function buildRuleBasedFallbackAiJson(
  facts: GodEyeFactsJson,
  fallbackReason: GodEyeFallbackReason,
): GodEyeAiJson {
  const winner = facts.match_summary.players.find((p) => p.final_rank === 1);
  const topHighlight = facts.highlights[0];
  const winnerName = winner?.nickname ?? topHighlight?.hero.nickname ?? '우승자';
  const matchLabel = facts.match_summary.match_type === 'ranked' ? '공식 랭크전' : '친선전';

  const matchHeadline = topHighlight
    ? `${winnerName} 우승! ${facts.match_summary.valid_hands}핸드 명승부`
    : `${winnerName}이(가) 제압한 ${matchLabel}`;

  const matchOneLiner = topHighlight
    ? `총 ${facts.match_summary.valid_hands}번의 치열한 승부 끝에 ${winnerName}이(가) 최후의 승자가 됐습니다. 특히 ${topHighlight.hand_no}핸드 ${topHighlight.pot_size.toLocaleString()}칩(${topHighlight.pot_in_bb}BB) 승부에서 숨겨진 패를 꼭 뒤집어 보세요!`
    : `총 ${facts.match_summary.valid_hands}핸드 끝에 ${winnerName}이(가) 테이블을 접수한 한 판이었습니다. 아래 명장면 카드를 쪼여 비하인드를 확인해 보세요!`;

  return {
    match_headline: matchHeadline,
    match_one_liner: matchOneLiner,
    highlights: facts.highlights.map(buildSingleFallbackHighlight),
    is_fallback: true,
    fallback_reason: fallbackReason,
  };
}
