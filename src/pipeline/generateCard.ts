import { PIPELINE_CONFIG } from "../config/pipeline";
import { INJECTION_GUARD } from "../context/assembler";
import { renderFieldBody } from "../context/format";
import type { Card, CastMember, FieldName, PlanFacts, PlanRecord, PlanSetting } from "../domain/card";
import { EMPTY_FACTS, EMPTY_SETTING, FIELD_NAMES, fieldText, isEmptyValue } from "../domain/card";
import { LOCK_AFTER_STAGE, STAGE_ORDER } from "../domain/fields";
import { buildRequest, complete } from "../llm/client";
import { beginRun, endRun, StaleRunError } from "../llm/runGuard";
import { parseModelJson, type LlmClient } from "../llm/types";
import { STAGE_PROMPTS } from "../prompts/load";
import { CostGuard } from "../router/cost";
import { escalationBudget } from "../router/escalate";
import { routeFor } from "../router/stages";
import { emit, fnv } from "../telemetry/events";
import { validateQuotes, type QuotePair } from "../validators/quotes";
import { validateSchema } from "../validators/schema";
import type { Finding } from "../validators/types";
import { placesDiverge } from "../validators/setting";
import { generateField, remember, repairField, type FieldWriteResult, type WriteEnv } from "./generateField";
import { shouldGenerate, shouldKeepDerived, walkStages } from "./dag";

export interface GenerateResult {
  card: Card;
  outcomes: { field: FieldName; status: FieldWriteResult["status"]; provider?: string }[];
  directives: string[];
  aborted: boolean;
  costAborted: boolean;
  costUSD: number;
  status: "ok" | "plan-failed" | "plan-invalid" | "setting-diverged";
}

let runSeq = 0;

const FIELD_SET = new Set<string>(FIELD_NAMES);

function digest(card: Card): string[] {
  return STAGE_ORDER.map((name) => {
    const value = card.fields[name].value;
    if (isEmptyValue(value)) return "";
    const text = renderFieldBody(value).trim();
    if (!text) return "";
    return `<<SOURCE field="${name}">>\n${text}\n<<END_SOURCE>>`;
  }).filter(Boolean);
}

type PlanRead = { ok: true; plan: PlanRecord } | { ok: false; reason: "schema" | "exclusive" | "cast" };

function normFact(fact: string): string {
  return fact
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((word) => word && word !== "a" && word !== "an" && word !== "the")
    .join(" ");
}

function readFacts(value: unknown): PlanFacts | null {
  if (!value || typeof value !== "object") return null;
  const body = value as Record<string, unknown>;
  const keys = ["relationship_status", "who_cheated", "who_is_present", "who_works_where", "stakes"] as const;
  const facts = {} as PlanFacts;
  for (const key of keys) {
    if (typeof body[key] !== "string") return null;
    facts[key] = body[key].trim();
  }
  return facts;
}

export function readPlan(parsed: unknown): PlanRead {
  if (!validateSchema("plan", parsed).pass) return { ok: false, reason: "schema" };
  const body = parsed as {
    ownership?: Record<string, unknown>;
    tells?: unknown[];
    beats?: { inciting?: unknown; opening?: unknown };
    voice_rules?: unknown[];
    contradictions?: QuotePair[];
    directives?: unknown[];
    facts?: unknown;
    factOwners?: PlanRecord["factOwners"];
    cast?: CastMember[];
    setting?: PlanSetting;
  };
  const ownership: Partial<Record<FieldName, string>> = {};
  for (const [key, value] of Object.entries(body.ownership ?? {})) {
    if (!FIELD_SET.has(key) || typeof value !== "string" || !value.trim()) continue;
    ownership[key as FieldName] = value.trim();
  }
  const seen = new Set<string>();
  for (const fact of Object.values(ownership)) {
    const norm = normFact(fact);
    if (!norm) continue;
    if (seen.has(norm)) return { ok: false, reason: "exclusive" };
    seen.add(norm);
  }
  const tells = (body.tells ?? []).filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
  const inciting = typeof body.beats?.inciting === "string" ? body.beats.inciting.trim() : "";
  const opening = typeof body.beats?.opening === "string" ? body.beats.opening.trim() : "";
  const voice_rules = (body.voice_rules ?? []).filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
  const facts = readFacts(body.facts);
  if (tells.length < 3 || !inciting || !opening || !facts || !body.factOwners || !body.cast || !body.setting) {
    return { ok: false, reason: "schema" };
  }
  if (body.cast.filter((member) => member.role === "protagonist").length !== 1) return { ok: false, reason: "cast" };
  const contradictions = (body.contradictions ?? []).filter(
    (item) => item && typeof item.quoteA === "string" && typeof item.quoteB === "string" && typeof item.a === "string",
  );
  const directives = (body.directives ?? []).filter((d): d is string => typeof d === "string" && d.trim().length > 0);
  return {
    ok: true,
    plan: {
      ownership,
      tells,
      beats: { inciting, opening },
      voice_rules,
      contradictions,
      directives,
      facts,
      factOwners: body.factOwners,
      cast: body.cast,
      setting: body.setting,
    },
  };
}

export function asPlan(parsed: unknown): PlanRecord | null {
  const read = readPlan(parsed);
  return read.ok ? read.plan : null;
}

type PlanFetch = PlanRecord | { reason: "schema" | "exclusive" | "cast" } | "aborted" | "cost";

function isPlan(value: PlanFetch): value is PlanRecord {
  return typeof value === "object" && value !== null && !("reason" in value);
}

async function requestPlan(card: Card, env: WriteEnv, attempt: number): Promise<PlanFetch> {
  if (env.control?.aborted) return "aborted";
  if (env.cost.exhausted) return "cost";
  const user = [
    INJECTION_GUARD,
    STAGE_PROMPTS.plan,
    env.seed?.trim() ? `<<SEED>>\n${env.seed.trim()}\n<<END_SEED>>` : "",
    env.brief ? `<<BRIEF>>\n${env.brief}\n<<END_BRIEF>>` : "",
    ...digest(card),
  ]
    .filter(Boolean)
    .join("\n\n");
  try {
    const req = buildRequest({
      route: routeFor("plan"),
      stage: "plan",
      user,
      cardId: env.cardId,
      attempt,
      systemCacheHit: env.systemCacheHit,
      runId: env.runId,
    });
    emit("stage.start", { stage: "plan", field: "plan" });
    const res = await complete(env.llm, req);
    env.systemCacheHit = true;
    env.cost.add(res.costUSD);
    emit("stage.done", { stage: "plan", field: "plan", tokens: res.inputTokens + res.outputTokens, cost: Number(res.costUSD.toFixed(6)), ms: 0 });
    const read = readPlan(parseModelJson(res.content));
    if (!read.ok) return { reason: read.reason };
    return read.plan;
  } catch (err) {
    if (err instanceof StaleRunError) return "aborted";
    return { reason: "schema" };
  }
}

async function runPlan(card: Card, env: WriteEnv): Promise<PlanRecord | "plan-failed" | "plan-invalid" | "aborted" | "cost"> {
  const first = await requestPlan(card, env, 1);
  if (first === "aborted" || first === "cost") return first;
  if (isPlan(first)) return first;
  const second = await requestPlan(card, env, 2);
  if (second === "aborted" || second === "cost") return second;
  if (isPlan(second)) return second;
  const reasons = new Set([first.reason, second.reason]);
  if (reasons.has("exclusive") || reasons.has("cast")) return "plan-invalid";
  return "plan-failed";
}

async function runAudit(card: Card, env: WriteEnv): Promise<void> {
  let cycles = 0;
  while (cycles < PIPELINE_CONFIG.auditCyclesPerCard) {
    cycles += 1;
    if (env.cost.exhausted || env.control?.aborted) return;
    const user = [INJECTION_GUARD, STAGE_PROMPTS.audit, ...digest(card)].join("\n\n");
    let parsed: { findings?: QuotePair[] };
    try {
      const req = buildRequest({
        route: routeFor("audit"),
        stage: "audit",
        user,
        cardId: env.cardId,
        attempt: cycles,
        systemCacheHit: env.systemCacheHit,
        runId: env.runId,
      });
      emit("stage.start", { stage: "audit", field: "audit" });
      const res = await complete(env.llm, req);
      env.systemCacheHit = true;
      env.cost.add(res.costUSD);
      emit("stage.done", { stage: "audit", field: "audit", tokens: res.inputTokens + res.outputTokens, cost: Number(res.costUSD.toFixed(6)), ms: 0 });
      parsed = parseModelJson(res.content) as { findings?: QuotePair[] };
    } catch {
      return;
    }
    if (!validateSchema("audit", parsed).pass) return;
    const findings = parsed.findings ?? [];
    if (findings.length === 0) return;
    const quotes = validateQuotes(card, findings);
    for (const finding of quotes.findings) {
      emit("validator.fail", {
        validator: "quotes",
        field: finding.field,
        kind: "quotes",
        quoteHash: fnv(finding.quoteA ?? finding.message),
      });
    }
    const valid = findings.filter((finding) => !quotes.findings.some((quoted) => quoted.quoteA === finding.quoteA));
    if (!valid.length) return;
    for (const finding of valid) {
      const field = finding.a as FieldName;
      if (!card.fields[field]) continue;
      const repairFinding: Finding = {
        validator: "audit",
        field,
        otherField: finding.b,
        blocking: true,
        kind: finding.kind,
        quoteA: finding.quoteA,
        quoteB: finding.quoteB,
        message: finding.fix || finding.kind || "contradiction",
      };
      const repaired = await repairField(card, field, repairFinding, env);
      if (repaired === "cost" || repaired === "aborted") return;
    }
  }
}

export function applyDerived(card: Card, field: "creator" | "character_version", value: string): void {
  if (shouldKeepDerived(card, field)) return;
  remember(card, field, value, { locked: true, useAsContext: false, origin: "manual" });
}

export async function generateCard(
  card: Card,
  opts: {
    llm: LlmClient;
    cardId?: string;
    brief?: string;
    seed?: string;
    creatorHandle?: string;
    planMode?: "always" | "off";
    control?: { aborted: boolean };
    onFieldStart?: (field: FieldName) => void;
    onFieldDone?: (field: FieldName, status: FieldWriteResult["status"], provider?: string) => void;
  },
): Promise<GenerateResult> {
  const runId = `run-${Date.now().toString(36)}-${runSeq += 1}`;
  beginRun(runId);
  try {
  const env: WriteEnv = {
    llm: opts.llm,
    cardId: opts.cardId ?? "card",
    brief: opts.brief,
    directives: card.meta.plan?.directives ?? [],
    ownership: { ...(card.meta.plan?.ownership ?? {}) },
    tells: [...(card.meta.plan?.tells ?? [])],
    beats: card.meta.plan?.beats ?? { inciting: "", opening: "" },
    voice_rules: [...(card.meta.plan?.voice_rules ?? [])],
    contradictions: [...(card.meta.plan?.contradictions ?? [])],
    facts: { ...(card.meta.plan?.facts ?? EMPTY_FACTS) },
    factOwners: { ...(card.meta.plan?.factOwners ?? {}) },
    cast: [...(card.meta.plan?.cast ?? [])],
    setting: {
      ...(card.meta.plan?.setting ?? EMPTY_SETTING),
      props: [...(card.meta.plan?.setting?.props ?? EMPTY_SETTING.props)],
      forbidden_nouns: [...(card.meta.plan?.setting?.forbidden_nouns ?? EMPTY_SETTING.forbidden_nouns)],
    },
    seed: opts.seed,
    runId,
    cost: new CostGuard(),
    escalations: escalationBudget(),
    control: opts.control,
    systemCacheHit: false,
  };
  const outcomes: GenerateResult["outcomes"] = [];
  let aborted = false;
  let costAborted = false;
  const handle = opts.creatorHandle || "companionhub";
  const finish = (status: GenerateResult["status"]): GenerateResult => ({
    card,
    outcomes,
    directives: env.directives,
    aborted,
    costAborted,
    costUSD: env.cost.spent,
    status,
  });

  if ((opts.planMode ?? "always") === "always") {
    const plan = await runPlan(card, env);
    if (plan === "plan-failed" || plan === "plan-invalid") {
      aborted = true;
      return finish(plan);
    }
    if (plan === "aborted") {
      aborted = true;
      return finish("ok");
    }
    if (plan === "cost") {
      costAborted = true;
      return finish("ok");
    }
    env.directives = plan.directives;
    env.ownership = plan.ownership;
    env.tells = plan.tells;
    env.beats = plan.beats;
    env.voice_rules = plan.voice_rules;
    env.contradictions = plan.contradictions;
    env.facts = plan.facts;
    env.factOwners = plan.factOwners;
    env.cast = plan.cast;
    env.setting = plan.setting;
    card.meta.plan = plan;
    if (env.cost.exhausted) costAborted = true;
  }

  for (const stage of walkStages(card)) {
    if (aborted || costAborted) break;
    if (env.control?.aborted) {
      aborted = true;
      break;
    }
    if (stage === "plan") continue;
    if (stage === "audit") {
      await runAudit(card, env);
      if (env.cost.exhausted) costAborted = true;
      continue;
    }
    const field = stage;
    if (field === "creator" || field === "character_version") {
      applyDerived(card, field, field === "creator" ? handle : "1.0.0");
      outcomes.push({ field, status: "filled" });
      continue;
    }
    if (!shouldGenerate(card, field)) {
      outcomes.push({ field, status: "skipped" });
      continue;
    }
    opts.onFieldStart?.(field);
    const result = await generateField(card, field, env);
    if (result.status === "filled" && LOCK_AFTER_STAGE.has(field)) {
      card.fields[field].policy.locked = true;
      card.fields[field].policy.useAsContext = true;
    }
    outcomes.push({ field, status: result.status, provider: result.provider });
    opts.onFieldDone?.(field, result.status, result.provider);
    if (field === "scenario" && placesDiverge(fieldText(card.fields.description.value), fieldText(card.fields.scenario.value), env.setting.place)) {
      aborted = true;
      return finish("setting-diverged");
    }
    if (result.status === "cost" || env.cost.exhausted) costAborted = true;
    if (env.control?.aborted) aborted = true;
  }

  return finish("ok");
  } finally {
    endRun(runId);
  }
}
