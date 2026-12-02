import type { Card, FieldName } from "../domain/card";
import type { Finding, GateResult } from "./types";
import { gate } from "./types";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Place words long enough to bind a scene. */
export function placeTokens(place: string): string[] {
  return place.split(/[^A-Za-z0-9]+/).filter((token) => token.length >= 4);
}

/** Last word of length >= 4, otherwise the last word. */
export function headNoun(anchor: string): string {
  const words = anchor.split(/[^A-Za-z0-9']+/).filter(Boolean);
  if (!words.length) return "";
  for (let i = words.length - 1; i >= 0; i--) {
    if (words[i].length >= 4) return words[i];
  }
  return words[words.length - 1];
}

export function placesDiverge(description: string, scenario: string, place: string): boolean {
  const tokens = placeTokens(place);
  if (!tokens.length) return false;
  if (!description.trim() || !scenario.trim()) return false;
  const desc = description.toLowerCase();
  const scene = scenario.toLowerCase();
  const shared = tokens.some((token) => desc.includes(token.toLowerCase()) && scene.includes(token.toLowerCase()));
  return !shared;
}

/** Blocking place, forbidden-noun, and anchor check for description and scenario. */
export function validateSetting(card: Card, field: FieldName, text: string): GateResult {
  if (field !== "description" && field !== "scenario") return gate([]);
  const setting = card.meta.plan?.setting;
  if (!setting) return gate([]);
  const findings: Finding[] = [];
  const tokens = placeTokens(setting.place);
  if (tokens.length && text.trim()) {
    const hay = text.toLowerCase();
    for (const token of tokens) {
      if (!hay.includes(token.toLowerCase())) {
        findings.push({
          validator: "setting",
          field,
          blocking: true,
          message: `place token ${token} missing`,
        });
      }
    }
  }
  for (const noun of setting.forbidden_nouns) {
    const trimmed = noun.trim();
    if (!trimmed) continue;
    if (new RegExp(`\\b${escapeRegExp(trimmed)}\\b`, "i").test(text)) {
      findings.push({
        validator: "setting",
        field,
        blocking: true,
        message: `forbidden noun ${trimmed}`,
      });
    }
  }
  if (field === "description" && setting.anchor.trim()) {
    const noun = headNoun(setting.anchor);
    if (noun && !text.toLowerCase().includes(noun.toLowerCase())) {
      findings.push({
        validator: "setting",
        field,
        blocking: true,
        message: `anchor head noun ${noun} missing`,
      });
    }
  }
  return gate(findings);
}
