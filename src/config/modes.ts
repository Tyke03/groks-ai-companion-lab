import type { FieldName } from "../domain/card";

/**
 * One-shot caps are characters. Word ranges are derived for the LENGTH line.
 * Staged does not live here: it uses token ceilings from budgets.ts and ignores chars.
 * A field belongs to exactly one mode's table.
 */
export const MODE_BUDGETS = {
  "one-shot": {
    description: { chars: 2200, words: [300, 360] },
    personality: { chars: 1300, words: [170, 210] },
    scenario: { chars: 1100, words: [55, 75] },
    first_mes: { chars: 1800, words: [90, 140] },
    mes_example: { chars: 3600, words: [480, 600] },
    system_prompt: { chars: 1600, words: [190, 250] },
    post_history_instructions: { chars: 550, words: [40, 55] },
    creator_notes: { chars: 900, words: [120, 150] },
    nickname: { chars: 60, words: [1, 2] },
    tags: { chars: 250, words: [12, 12] },
    alternate_greetings: { chars: 900, words: [120, 150] },
    group_only_greetings: { chars: 900, words: [120, 150] },
  },
  staged: {
    // token ceilings only; exempt from char caps
  },
} as const;

export type OneShotField = keyof typeof MODE_BUDGETS["one-shot"];

export function oneShotBudget(field: FieldName | string): (typeof MODE_BUDGETS)["one-shot"][OneShotField] | undefined {
  if (Object.prototype.hasOwnProperty.call(MODE_BUDGETS["one-shot"], field)) {
    return MODE_BUDGETS["one-shot"][field as OneShotField];
  }
  return undefined;
}
