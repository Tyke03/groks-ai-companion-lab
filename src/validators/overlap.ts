import type { Card, FieldName } from "../domain/card";
import { fieldText } from "../domain/card";
import type { Finding, GateResult } from "./types";
import { gate } from "./types";
import { dice, normalizeSentence, splitSentences } from "./bleed";

const OPENING = 0.55;
const ALT_PAIR = 0.5;

function sentences(text: string): string[] {
  return splitSentences(text).map(normalizeSentence).filter(Boolean);
}

function firstHit(left: string[], right: string[], threshold: number): { a: string; b: string } | null {
  for (const a of left) {
    for (const b of right) {
      if (dice(a, b) >= threshold) return { a, b };
    }
  }
  return null;
}

function hit(field: FieldName, other: FieldName, pair: { a: string; b: string }, message: string): Finding {
  return {
    validator: "overlap",
    field,
    otherField: other,
    blocking: true,
    kind: "overlap",
    quoteA: pair.a,
    quoteB: pair.b,
    message,
  };
}

/** Blocking sentence overlap between the opener, the scene, and alternate greetings. */
export function validateOverlap(card: Card, field: FieldName): GateResult {
  if (field !== "first_mes" && field !== "scenario" && field !== "alternate_greetings") return gate([]);
  const opening = sentences(fieldText(card.fields.first_mes.value));
  const scene = sentences(fieldText(card.fields.scenario.value));
  const alts = Array.isArray(card.fields.alternate_greetings.value)
    ? card.fields.alternate_greetings.value.map((item) => sentences(item))
    : [];
  const findings: Finding[] = [];

  if (field === "first_mes" || field === "scenario") {
    const shared = firstHit(opening, scene, OPENING);
    if (shared) {
      findings.push(hit(
        field,
        field === "first_mes" ? "scenario" : "first_mes",
        shared,
        "first_mes and scenario share a sentence",
      ));
    }
  }

  if (field === "first_mes" || field === "alternate_greetings") {
    for (const item of alts) {
      const shared = firstHit(opening, item, OPENING);
      if (shared) {
        findings.push(hit(
          field,
          field === "first_mes" ? "alternate_greetings" : "first_mes",
          shared,
          "first_mes and alternate_greetings share a sentence",
        ));
        break;
      }
    }
  }

  if (field === "alternate_greetings") {
    for (let i = 0; i < alts.length; i++) {
      for (let j = i + 1; j < alts.length; j++) {
        const shared = firstHit(alts[i], alts[j], ALT_PAIR);
        if (shared) {
          findings.push(hit(field, "alternate_greetings", shared, "alternate_greetings repeat a sentence"));
          return gate(findings);
        }
      }
    }
  }

  return gate(findings);
}
