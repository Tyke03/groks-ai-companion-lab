import type { Card, FieldName } from "../domain/card";
import { fieldText } from "../domain/card";
import type { Finding, GateResult } from "./types";
import { gate } from "./types";

const PROSE = new Set<FieldName>([
  "description",
  "personality",
  "scenario",
  "first_mes",
  "alternate_greetings",
  "group_only_greetings",
  "mes_example",
  "system_prompt",
  "post_history_instructions",
  "creator_notes",
]);

const WATCH: FieldName[] = ["first_mes", "mes_example", "alternate_greetings", "group_only_greetings"];

const CONTENT_STOP = new Set(["a", "an", "the", "of", "to", "and", "or", "her", "his", "she", "he", "their", "its"]);

/** Longest content-word bigram. Ties take the later gram. */
export function tellCore(tell: string): string {
  const words = tell.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
  const content = words.filter((word) => !CONTENT_STOP.has(word));
  if (content.length < 2) return content.join(" ");
  let best = "";
  let bestLen = -1;
  for (let i = 0; i < content.length - 1; i++) {
    const gram = `${content[i]} ${content[i + 1]}`;
    const len = content[i].length + content[i + 1].length;
    if (len >= bestLen) {
      best = gram;
      bestLen = len;
    }
  }
  return best;
}

/** True when the two content words appear in order, stopwords allowed between them. */
export function coreAppears(text: string, core: string): boolean {
  const parts = core.split(" ").filter(Boolean);
  if (parts.length < 2) return false;
  const [left, right] = parts;
  const stops = [...CONTENT_STOP].join("|");
  const pattern = `\\b${left}\\b(?:\\s+(?:${stops})\\b)*\\s+\\b${right}\\b`;
  return new RegExp(pattern, "i").test(text);
}

/** Blocking when a tell's core is in personality and also in an opener, example, or greeting. */
export function validateTellDedupe(card: Card, field: FieldName): GateResult {
  const tells = card.meta.plan?.tells;
  if (!tells?.length || !PROSE.has(field)) return gate([]);
  const findings: Finding[] = [];
  const personality = fieldText(card.fields.personality.value);
  for (const tell of tells) {
    const core = tellCore(tell);
    if (!core.includes(" ")) continue;
    if (!coreAppears(personality, core)) continue;
    const hits = WATCH.filter((name) => coreAppears(fieldText(card.fields[name].value), core));
    if (!hits.length) continue;
    const here = field === "personality" || hits.includes(field);
    if (!here) continue;
    findings.push({
      validator: "tellDedupe",
      field,
      blocking: true,
      message: `tell core "${core}" repeated outside personality`,
    });
  }
  return gate(findings);
}
