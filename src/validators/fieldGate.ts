import { TOKEN_BUDGETS } from "../config/budgets";
import { oneShotBudget } from "../config/modes";
import { countTokens } from "../context/budgets";
import type { Card, FieldName } from "../domain/card";
import { fieldText } from "../domain/card";
import { FIELD_REGISTRY } from "../domain/fields";
import { validateAgency } from "./agency";
import { validateArrayShape } from "./arrayShape";
import { validateBudget } from "./budget";
import { validateCast } from "./cast";
import { validateJargon } from "./jargon";
import { validateSetting } from "./setting";
import { validateTellDedupe } from "./tellDedupe";
import { validateMacro } from "./macro";
import { validateMarkdown } from "./markdown";
import { validateNgram } from "./ngram";
import { validateOverlap } from "./overlap";
import { validatePov } from "./pov";
import { validateRefs } from "./refs";
import type { Finding, GateResult } from "./types";
import { gate } from "./types";

const SEMVERISH = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

function mesExampleOk(text: string): string | null {
  const starts = text.match(/<START>/g)?.length ?? 0;
  if (starts < 2 || starts > 3) return "mes_example needs 2 or 3 <START> blocks";
  if (!/\{\{user\}\}\s*:/.test(text) || !/\{\{char\}\}\s*:/.test(text)) {
    return "mes_example needs {{user}}: and {{char}}: lines";
  }
  return null;
}

function budgetFindings(card: Card, field: FieldName, tokens: number, text: string): Finding[] {
  const mode = card.meta.runMode === "staged" ? "staged" : "one-shot";
  if (mode === "one-shot") {
    const row = oneShotBudget(field);
    if (!row) return [];
    const value = card.fields[field].value;
    if (FIELD_REGISTRY[field].format === "array" && Array.isArray(value)) {
      const over = value.find((item) => item.length > row.chars);
      if (!over) return [];
      return [{
        validator: "budget",
        field,
        blocking: true,
        message: `${over.length} characters over cap ${row.chars}`,
      }];
    }
    if (text.length > row.chars) {
      return [{
        validator: "budget",
        field,
        blocking: true,
        message: `${text.length} characters over cap ${row.chars}`,
      }];
    }
    return [];
  }
  const budget = TOKEN_BUDGETS[field];
  const value = card.fields[field].value;
  if (FIELD_REGISTRY[field].format === "array" && Array.isArray(value)) {
    return value.flatMap((item) => validateBudget(field, countTokens(item), budget).findings);
  }
  return validateBudget(field, tokens, budget).findings;
}

export function validateWrittenField(card: Card, field: FieldName, tokens: number): GateResult {
  const state = card.fields[field];
  const text = fieldText(state.value);
  const findings: Finding[] = [];
  findings.push(...validateMarkdown(field, text).findings);
  findings.push(...budgetFindings(card, field, tokens, text));
  if (field === "nickname") {
    const nick = text.trim();
    const name = fieldText(card.fields.name.value).trim();
    if (nick && name && nick.toLowerCase() === name.toLowerCase()) {
      findings.push({
        validator: "nickname",
        field,
        blocking: true,
        message: "nickname duplicates name",
      });
    }
  }
  findings.push(...validateAgency(field, text).findings);
  findings.push(...validateMacro(card, field, text).findings);
  findings.push(...validatePov(field, text).findings);
  findings.push(...validateCast(card, field, text).findings);
  findings.push(...validateSetting(card, field, text).findings);
  findings.push(...validateTellDedupe(card, field).findings);
  findings.push(...validateRefs(card, field, text).findings);
  findings.push(...validateOverlap(card, field).findings);
  findings.push(...validateNgram(card, field).findings);
  if (FIELD_REGISTRY[field].lint.includes("semver-ish") && text.trim() && !SEMVERISH.test(text.trim())) {
    findings.push({
      validator: "semver",
      field,
      blocking: true,
      message: "character_version is not semver-ish",
    });
  }
  if (field === "creator_notes") {
    findings.push(...validateJargon(field, text, true).findings);
    if (!text.includes("Intended user:")) {
      findings.push({
        validator: "creatorNotes",
        field,
        blocking: true,
        message: "missing Intended user: line",
      });
    }
    if (card.meta.realPerson && !text.includes("This character is based on a real person and is a work of fiction.")) {
      findings.push({
        validator: "realPerson",
        field,
        blocking: true,
        message: "real-person disclaimer missing",
      });
    }
  }
  if (field === "mes_example") {
    const problem = mesExampleOk(text);
    if (problem) findings.push({ validator: "mesExample", field, blocking: true, message: problem });
  }
  if (field === "post_history_instructions") {
    const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
    const bullets = lines.filter((line) => /^([-*•]|\d+[.)])\s+/.test(line)).length;
    if (lines.length > 4 || bullets > 3) {
      findings.push({
        validator: "phi",
        field,
        blocking: true,
        message: "post_history_instructions exceeds 4 lines or 3 bullets",
      });
    }
  }
  if (FIELD_REGISTRY[field].format === "array") {
    findings.push(...validateArrayShape(field, state.value).findings);
    const max = FIELD_REGISTRY[field].maxItemChars;
    if (max && Array.isArray(state.value) && state.value.some((item) => item.length > max)) {
      findings.push({ validator: "arrayShape", field, blocking: true, message: `item over ${max} characters` });
    }
  }
  return gate(findings);
}
