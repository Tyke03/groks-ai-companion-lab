import type { FieldName } from "../domain/card";
import type { GateResult } from "./types";
import { gate } from "./types";

const YOU = /\byou\b|\byour\b/i;
const CHECKED = new Set<FieldName>([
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

function outsideQuotes(text: string): string {
  let out = "";
  let quote: '"' | "“" | null = null;
  for (const ch of text) {
    if (quote) {
      if ((quote === '"' && ch === '"') || (quote === "“" && ch === "”")) quote = null;
      else out += " ";
      continue;
    }
    if (ch === '"') {
      quote = '"';
      continue;
    }
    if (ch === "“") {
      quote = "“";
      continue;
    }
    out += ch;
  }
  return out;
}

/** Blocking second person outside quoted speech. */
export function validatePov(field: FieldName, text: string): GateResult {
  if (!CHECKED.has(field)) return gate([]);
  if (!YOU.test(outsideQuotes(text))) return gate([]);
  return gate([
    {
      validator: "pov",
      field,
      blocking: true,
      message: "you/your outside quoted speech",
    },
  ]);
}
