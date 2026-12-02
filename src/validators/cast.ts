import type { Card, CastMember, FieldName } from "../domain/card";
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

/** Sentence-initial words that are not cast members. Exactly forty. */
const STOP = new Set([
  "the", "a", "an", "she", "he", "her", "his", "they", "it", "this",
  "that", "then", "and", "but", "when", "after", "before", "one", "there", "here",
  "now", "still", "once", "later", "soon", "again", "also", "even", "just", "only",
  "so", "yet", "if", "on", "in", "at", "from", "with", "for", "to",
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function prepare(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/\{\{user\}\}\s*:/i.test(line))
    .join("\n")
    .replace(/Intended user:/g, " ")
    .replace(/<[^>\n]+>/g, " ")
    .replace(/\{\{[^}]+\}\}/g, " ");
}

function knownWords(cast: CastMember[]): Set<string> {
  const known = new Set<string>();
  for (const member of cast) {
    for (const word of member.name.split(/[^A-Za-z0-9'’-]+/)) {
      const lower = word.toLowerCase();
      if (lower) known.add(lower);
    }
  }
  return known;
}

function unknownCapitals(text: string, known: Set<string>): string[] {
  const unknown: string[] = [];
  const body = prepare(text);
  let sentenceStart = true;
  for (let i = 0; i < body.length; ) {
    const ch = body[i];
    if (/[A-Za-z]/.test(ch)) {
      let j = i + 1;
      while (j < body.length && /[A-Za-z'’-]/.test(body[j])) j++;
      const token = body.slice(i, j);
      const lower = token.toLowerCase().replace(/['’]/g, "");
      const capital = token[0] >= "A" && token[0] <= "Z";
      if (capital && !known.has(lower) && !(sentenceStart && STOP.has(lower))) unknown.push(token);
      sentenceStart = false;
      i = j;
      continue;
    }
    if (ch === "." || ch === "!" || ch === "?" || ch === "\n" || ch === "\"" || ch === "“" || ch === "”") {
      sentenceStart = true;
    }
    i++;
  }
  return unknown;
}

export function memberNamed(text: string, member: CastMember): boolean {
  if (member.role === "protagonist" && /\{\{char\}\}/.test(text)) return true;
  const words = member.name.trim().split(/\s+/).filter((word) => word.length >= 2);
  if (!words.length) return false;
  return words.every((word) => new RegExp(`\\b${escapeRegExp(word)}\\b`, "i").test(text));
}

/** Blocking cast check for prose fields. */
export function validateCast(card: Card, field: FieldName, text: string): GateResult {
  if (!PROSE.has(field)) return gate([]);
  const cast = card.meta.plan?.cast;
  if (!cast?.length) return gate([]);
  const findings: Finding[] = [];
  const unknown = unknownCapitals(text, knownWords(cast));
  if (unknown.length) {
    findings.push({
      validator: "cast",
      field,
      blocking: true,
      message: `unknown cast token ${unknown.join(", ")}`,
    });
  }
  const present = cast.filter((member) => member.present);
  if (field === "description" || field === "scenario") {
    for (const member of present) {
      if (!memberNamed(text, member)) {
        findings.push({
          validator: "cast",
          field,
          blocking: true,
          message: `present cast member ${member.name || member.role} missing from ${field}`,
        });
      }
    }
  }
  if (field !== "scenario") {
    const scenario = fieldText(card.fields.scenario.value);
    if (scenario.trim()) {
      for (const member of present) {
        if (!memberNamed(scenario, member)) {
          findings.push({
            validator: "cast",
            field,
            blocking: true,
            message: `present cast member ${member.name || member.role} missing from scenario`,
          });
        }
      }
    }
  }
  return gate(findings);
}
