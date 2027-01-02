import {
  formatBetSizeKoreanSpeech,
  formatHandNameKoreanSpeech,
  formatHoleCardsKoreanSpeech,
} from './cardSpeech.ts';
import { formatGodEyeDisplayText, harmonizeKoreanParticle } from './textProcessing.ts';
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
      return '첫 베팅 순간';
    case 'flop':
      return '공용 카드 석 장이 깔린 순간';
    case 'turn':
      return '네 번째 카드가 열린 순간';
    case 'river':
      return '마지막 카드가 열린 승부처';
    default:
      return '결정적 승부처';
  }
}

function getHighlightPressureClause(h: GodEyeHighlightFact): string {
  const aggressive = [...h.key_actions]
    .reverse()
    .find((a) => a.is_all_in || a.action === 'all_in' || a.action === 'bet' || a.action === 'raise');
  if (!aggressive) return '과감한 승부수로';
  const phrase = formatBetSizeKoreanSpeech(aggressive.pot_ratio_pct, aggressive.is_all_in);
  if (phrase === '판돈의 절반 넘게') {
    return '판돈의 절반이 넘는 베팅으로';
  }
  return `${phrase}${harmonizeKoreanParticle(phrase, '로')}`;
}

function withParticle(phrase: string, particle: '로' | '를' | '가' | '는'): string {
  return `${phrase}${harmonizeKoreanParticle(phrase, particle)}`;
}

function buildSingleFallbackHighlight(h: GodEyeHighlightFact): GodEyeAiHighlight {
  const heroName = `${h.hero.nickname} 님`;
  const villainName = h.villain ? `${h.villain.nickname} 님` : '상대방';
  const heroCards = formatHoleCardsKoreanSpeech(h.hero.hole_cards);
  const villainCards = h.villain ? formatHoleCardsKoreanSpeech(h.villain.hole_cards) : '';
  const heroHand = formatHandNameKoreanSpeech(h.hero.final_hand_name);
  const villainHand = formatHandNameKoreanSpeech(h.villain?.final_hand_name);
  const heroCardWithHand = heroHand ? `${heroCards}, ${heroHand}` : heroCards;
  const villainCardWithHand = villainHand ? `${villainCards}, ${villainHand}` : villainCards;
  const potChips = `${Math.round(h.pot_size).toLocaleString()}칩`;
  const foldStreetText = formatStreetKo(h.villain?.folded_street ?? null);
  const pressureClause = getHighlightPressureClause(h);

  const finalize = (hl: GodEyeAiHighlight): GodEyeAiHighlight => ({
    highlight_id: hl.highlight_id,
    witty_title: formatGodEyeDisplayText(hl.witty_title),
    spoiler_teaser: formatGodEyeDisplayText(hl.spoiler_teaser),
    commentary: formatGodEyeDisplayText(hl.commentary),
    mvp_reaction: formatGodEyeDisplayText(hl.mvp_reaction),
  });

  switch (h.category_code) {
    case 'BLUFF_SHOCK':
      return finalize({
        highlight_id: h.highlight_id,
        witty_title: `${h.hero.nickname} 님의 배짱 뻥카 승부`,
        spoiler_teaser: `${potChips} 판돈을 끝까지 밀어붙인 ${heroName}, 과연 진짜 좋은 패였을까요?`,
        commentary: `과감한 선택이네요. ${h.hand_no}번째 판에서 진짜 간 큰 한 방이 나왔습니다. ${heroName}이 ${pressureClause} ${potChips} 판돈을 밀어붙여 ${villainName}의 폴드를 끌어냈죠. 숨겨진 패를 뒤집어 보니 ${heroName}의 손에는 ${heroCardWithHand}뿐이었고${
          villainCardWithHand
            ? `, ${foldStreetText}에 물러선 ${villainName}은 ${withParticle(villainCardWithHand, '를')} 들고 있었네요.`
            : '네요.'
        } 끝까지 표정 하나 안 바꾼 배짱이 테이블을 완전히 접수했습니다!`,
        mvp_reaction: '강심장 뻥카 대성공',
      });

    case 'HERO_FOLD':
      return finalize({
        highlight_id: h.highlight_id,
        witty_title: `${h.villain?.nickname ?? '상대'} 님, 눈물의 큰 패 접기`,
        spoiler_teaser: `${foldStreetText}에 한참 고민하다 패를 덮은 ${villainName}, 대체 뭘 버린 걸까요?`,
        commentary: `엄청난 승부입니다, 이 장면은 다시 봐도 감탄이 절로 나옵니다. ${h.hand_no}번째 판 ${potChips} 승부에서 ${villainName}이 ${foldStreetText}에 끝내 카드를 내려놓았어요. 덮어 둔 패를 열어 보니 무려 ${villainCardWithHand}였고, 판을 챙긴 ${heroName}의 손에는 ${withParticle(heroCardWithHand, '가')} 들어 있었죠. 이걸 참고 접었다니 정말 잊지 못할 심리전이네요!`,
        mvp_reaction: '이걸 참고 눕네',
      });

    case 'ICE_HEART_SNIPE':
      return finalize({
        highlight_id: h.highlight_id,
        witty_title: `${h.hero.nickname} 님의 차가운 얼음심장 저격`,
        spoiler_teaser: `세 판 연속 꾹 참고 기다리던 ${heroName}, 마침내 방아쇠를 당겼습니다.`,
        commentary: `기다림의 미학이 뭔지 제대로 보여준 ${h.hand_no}번째 판이었어요. 세 판 연속 흔들리지 않고 숨을 고르던 ${heroName}이 ${withParticle(heroCardWithHand, '로')} 딱 타이밍을 잡아 ${potChips} 판돈을 깔끔하게 낚아챘죠.${
          villainCardWithHand ? ` 정면으로 맞섰던 ${villainName}의 패는 ${villainCardWithHand}였네요.` : ''
        } 꾹 참다 터뜨린 한 방이라 타격감이 배로 짜릿했습니다!`,
        mvp_reaction: '냉혈 저격 대성공',
      });

    case 'ALLIN_CLASH':
      return finalize({
        highlight_id: h.highlight_id,
        witty_title: `${potChips} 정면 올인 대충돌`,
        spoiler_teaser: `칩을 전부 걸고 부딪힌 ${h.hand_no}번째 판, 테이블 공기가 한순간에 얼어붙었습니다.`,
        commentary: `엄청난 승부입니다, 드디어 터질 게 터졌습니다. ${h.hand_no}번째 판에서 남은 칩을 전부 건 올인 승부가 벌어지며 순식간에 ${potChips}이 한가운데 쌓였어요. 결과는 ${withParticle(heroCardWithHand, '를')} 쥔 ${heroName}의 완승${
          villainCardWithHand
            ? `, 맞불을 놓았던 ${villainName}의 ${withParticle(villainCardWithHand, '는')} 아쉽게 고개를 숙였네요.`
            : '이었죠.'
        } 경기 흐름을 단숨에 뒤바꾼 묵직한 한 판이었습니다!`,
        mvp_reaction: '올인 정면 돌파',
      });

    case 'COOLER_REVERSAL':
      return finalize({
        highlight_id: h.highlight_id,
        witty_title: `마지막까지 심장 쫄깃한 대역전극`,
        spoiler_teaser: `마지막 카드 한 장에 희비가 갈린 ${potChips} 명승부, 절대 놓치지 마세요.`,
        commentary: `정말 영화 같은 승부가 펼쳐졌습니다. ${h.hand_no}번째 판 ${potChips} 정면 승부에서 두 사람 모두 쉽게 물러설 수 없는 패로 맞부딪혔어요. 끝내 ${withParticle(heroCardWithHand, '를')} 완성한 ${heroName}이 활짝 웃었고${
          villainCardWithHand
            ? `, ${withParticle(villainCardWithHand, '를')} 들었던 ${villainName}은 마지막 순간 아쉬움을 삼켰습니다.`
            : '습니다.'
        } 누구라도 칩을 밀어 넣을 수밖에 없던 짜릿한 명장면이네요!`,
        mvp_reaction: '극장판 대역전 작렬',
      });

    case 'BIG_POT':
    default:
      return finalize({
        highlight_id: h.highlight_id,
        witty_title: `${h.hand_no}번째 판 ${potChips} 대형 승부`,
        spoiler_teaser: `테이블에서 가장 뜨거운 판돈이 쌓였던 순간, 승자의 패는 무엇이었을까요?`,
        commentary: `${h.hand_no}번째 판에서 ${potChips} 규모의 큼직한 판돈이 걸리며 치열한 눈치 싸움이 펼쳐졌어요. 결국 ${withParticle(heroCardWithHand, '를')} 앞세운 ${heroName}이 승기를 잡았고${
          villainCardWithHand ? `, 끝까지 버텼던 ${villainName}의 패는 ${villainCardWithHand}였네요.` : '네요.'
        } 경기 판도를 확 기울인 핵심 승부처였습니다!`,
        mvp_reaction: '승부처 완벽 장악',
      });
  }
}

/**
 * Deterministic rule-based fallback commentary matching the exact Gemini `ai_json`
 * schema 1:1 with natural Korean variety-show caster narration (zero symbols, zero jargon,
 * zero position abbreviations, zero bot mentions, spoiler-free teasers).
 */
export function buildRuleBasedFallbackAiJson(
  facts: GodEyeFactsJson,
  fallbackReason: GodEyeFallbackReason,
): GodEyeAiJson {
  const winner = facts.match_summary.players.find((p) => p.final_rank === 1);
  const topHighlight = facts.highlights[0];
  const winnerNick = winner?.nickname ?? topHighlight?.hero.nickname ?? '우승자';
  const winnerName = `${winnerNick} 님`;
  const matchLabel = facts.match_summary.match_type === 'ranked' ? '공식 랭크전' : '친선전';
  const topPotChips = topHighlight ? `${Math.round(topHighlight.pot_size).toLocaleString()}칩` : '';

  const matchHeadline = formatGodEyeDisplayText(
    topHighlight
      ? `${winnerNick} 님 우승! 손에 땀 쥔 명승부`
      : `${winnerNick} 님이 접수한 ${matchLabel}`,
  );

  const matchOneLiner = formatGodEyeDisplayText(
    topHighlight
      ? `총 ${facts.match_summary.valid_hands}번의 치열한 눈치 싸움 끝에 ${winnerName}이 최후의 승자가 됐어요. 특히 ${topHighlight.hand_no}번째 판 ${topPotChips} 승부에 숨어 있던 패를 지금 바로 뒤집어 보세요.`
      : `총 ${facts.match_summary.valid_hands}번의 승부 끝에 ${winnerName}이 테이블을 접수한 한 판이었어요. 아래 명장면 카드를 쪼여 비하인드를 확인해 보세요.`,
  );

  return {
    match_headline: matchHeadline,
    match_one_liner: matchOneLiner,
    highlights: facts.highlights.map(buildSingleFallbackHighlight),
    is_fallback: true,
    fallback_reason: fallbackReason,
  };
}
