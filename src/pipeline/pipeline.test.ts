import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, beforeEach } from "vitest";
import { buildContext } from "../context/assembler";
import { TOKEN_BUDGETS } from "../config/budgets";
import { MODE_BUDGETS } from "../config/modes";
import { budgetPasses, countTokens, textOfTokenLength } from "../context/budgets";
import { evaluatorBudgets } from "../eval/evaluateCard";
import { parseItems, serializeItems } from "../context/format";
import { createEmptyCard, writeField } from "../domain/create";
import { EMPTY_FACTS, FIELD_NAMES, fieldText, isEmptyValue, type FieldName, type PlanRecord } from "../domain/card";
import { assertRegistryCoversAll, FIELD_REGISTRY, STAGE_ORDER } from "../domain/fields";
import { buildRequest, complete, withMeasuredCost } from "../llm/client";
import { createMockLlm } from "../llm/mock";
import { beginRun, endRun, StaleRunError } from "../llm/runGuard";
import type { LlmClient, LlmRequest, LlmResponse } from "../llm/types";
import { convertCharacter, sniff } from "./convertCharacter";
import { dryRun, targetIsExcluded } from "./dryRun";
import { exportCard } from "./export";
import { generateCard } from "./generateCard";
import { generateField, repairField } from "./generateField";
import { CostGuard, priceUSD } from "../router/cost";
import { escalatedRoute, escalationBudget } from "../router/escalate";
import { routeFor } from "../router/stages";
import { balanceMarkdown, validateMarkdown } from "../validators/markdown";
import { validateBleed } from "../validators/bleed";
import { validateWrittenField } from "../validators/fieldGate";
import { placeTokens } from "../validators/setting";
import { coreAppears, tellCore } from "../validators/tellDedupe";
import { compileAll, validateSchema } from "../validators/schema";
import { clearEvents, readEvents } from "../telemetry/events";

const fixture = (name: string) => readFileSync(resolve(__dirname, "../fixtures", name), "utf8");

function planJson(extra: Partial<PlanRecord> = {}): string {
  return JSON.stringify({
    ownership: {},
    tells: ["a glance toward the door", "a pause before the answer", "one hand kept on the rail"],
    beats: { inciting: "the crate shifts between them", opening: "she waits for the first word" },
    voice_rules: ["short sentences", "no comfort offered", "name the object in hand"],
    contradictions: [],
    directives: [],
    facts: {
      relationship_status: "acquaintances, no prior bond",
      who_cheated: "nobody",
      who_is_present: "the character and one visitor",
      who_works_where: "on duty at the scene",
      stakes: "the meeting can still go wrong",
    },
    factOwners: { relationship_status: "description", who_cheated: "personality" },
    cast: [
      { id: "lead", name: "Mara", role: "protagonist", relationship: "self", present: false, facts: [] },
      { id: "partner", name: "Ivo", role: "partner", relationship: "acquaintance", present: false, facts: [] },
    ],
    setting: { anchor: "", place: "", time: "", props: ["crate"], forbidden_nouns: [] },
    ...extra,
  });
}

function lockAll(card: ReturnType<typeof createEmptyCard>) {
  for (const name of FIELD_NAMES) {
    card.fields[name].policy.locked = true;
    if (isEmptyValue(card.fields[name].value)) {
      card.fields[name].value = Array.isArray(card.fields[name].value) ? ["kept"] : "kept";
    }
  }
}

function envFor(llm: ReturnType<typeof createMockLlm>) {
  return {
    llm,
    cardId: "budget",
    directives: [] as string[],
    ownership: {} as PlanRecord["ownership"],
    tells: [] as string[],
    beats: { inciting: "", opening: "" },
    voice_rules: [] as string[],
    contradictions: [] as PlanRecord["contradictions"],
    facts: { ...EMPTY_FACTS },
    factOwners: {} as PlanRecord["factOwners"],
    cast: [
      { id: "lead", name: "Mara", role: "protagonist" as const, relationship: "self", present: false, facts: [] },
      { id: "partner", name: "Ivo", role: "partner" as const, relationship: "acquaintance", present: false, facts: [] },
    ],
    setting: { anchor: "", place: "", time: "", props: ["crate"], forbidden_nouns: [] as string[] },
    cost: new CostGuard(),
    escalations: escalationBudget(),
    systemCacheHit: false,
  };
}

describe("ccv3 authoring pipeline", () => {
  beforeEach(() => clearEvents());

  it("registry covers every field", () => {
    assertRegistryCoversAll();
    expect(STAGE_ORDER).toHaveLength(15);
    const fromEval = evaluatorBudgets();
    for (const name of FIELD_NAMES) {
      expect(FIELD_REGISTRY[name].budgetTokens).toBe(TOKEN_BUDGETS[name]);
      expect(fromEval[name]).toBe(TOKEN_BUDGETS[name]);
    }
    expect(STAGE_ORDER.indexOf("first_mes")).toBeLessThan(STAGE_ORDER.indexOf("scenario"));
    expect(STAGE_ORDER).toEqual([
      "name",
      "nickname",
      "tags",
      "description",
      "personality",
      "first_mes",
      "scenario",
      "alternate_greetings",
      "group_only_greetings",
      "mes_example",
      "system_prompt",
      "post_history_instructions",
      "creator_notes",
      "creator",
      "character_version",
    ]);
  });

  it("1–3 assembler hides the target, keeps later anchors, drops future seeds", () => {
    const card = createEmptyCard();
    writeField(card, "name", "Mara Voss", { locked: true, useAsContext: true, origin: "manual" });
    writeField(card, "mes_example", "<START>\n{{user}}: Hi\n{{char}}: Evening.", {
      locked: true,
      useAsContext: true,
      origin: "manual",
    });
    writeField(card, "personality", "She counts exits before she speaks.", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    for (const field of STAGE_ORDER) {
      if (field === "creator" || field === "character_version") continue;
      const ctx = buildContext(field, card);
      expect(targetIsExcluded(ctx, field)).toBe(true);
    }
    const description = buildContext("description", card);
    expect(description).toContain("<<TIER_A>>");
    expect(description).toContain("### mes_example");
    expect(description).toContain("### name");
    expect(description.split("<<FIELD_CONTRACT>>")[0]).not.toContain("### personality");
    const scenario = buildContext("scenario", card);
    expect(scenario).toContain("### personality");
    expect(scenario).toContain("## RAW SEED");
  });

  it("4–5 item codec round-trips four greetings and does not merge blank lines", () => {
    const items = ["alpha", "beta", "gamma", "delta"];
    expect(parseItems(serializeItems(items))).toEqual(items);
    const merged = fixture("array_merge.json");
    const blob = JSON.parse(merged).alternate_greetings[0] as string;
    expect(parseItems(blob)).toHaveLength(2);
  });

  it("6 blob import sets imported_raw and does not trap the blob in description", async () => {
    const blob = fixture("blob_wpp.txt");
    expect(sniff(blob)).toBe("wpp");
    expect(sniff(fixture("blob_v1.json"))).toBe("v1");
    expect(sniff(fixture("blob_v2.json"))).toBe("v2");
    expect(sniff(fixture("blob_malformed.json"))).toBe("raw");
    const cand = (value: string) => ({ value, confidence: 0.9 });
    const fields = {
      description: cand("Short black coat, a scar through the left brow."),
      personality: cand("She trusts nobody and counts exits."),
      scenario: cand("Rain on the pier, a crate between them."),
      first_mes: cand("The crate sits between them. She waits."),
      mes_example: cand("<START>\n{{user}}: Who?\n{{char}}: Count the exits."),
      system_prompt: cand("Play her wary."),
      post_history_instructions: cand("Keep her wary."),
      creator_notes: cand("Intended user: noir players."),
    };
    const llm = createMockLlm({
      extract: JSON.stringify({ fields: { ...fields, name: cand("Lina Kade") } }),
      plan: planJson({ ownership: { name: "Lina Kade" }, directives: ["Keep the scar in description."] }),
    });
    const card = await convertCharacter(blob, llm);
    expect(card.fields.description.policy.origin).toBe("imported_raw");
    expect(card.fields.personality.policy.origin).toBe("imported_raw");
    expect(card.fields.description.policy.locked).toBe(false);
    expect(fieldText(card.fields.description.value)).toBe("Short black coat, a scar through the left brow.");
    expect(fieldText(card.fields.description.value)).not.toContain("[character");
    expect(fieldText(card.fields.description.value)).not.toBe(blob.trim());
    expect(fieldText(card.fields.name.value)).toBe("Lina Kade");
    expect(card.meta.plan?.directives).toContain("Keep the scar in description.");
    expect(card.meta.plan?.ownership.name).toBe("Lina Kade");

    const hostile = createMockLlm({
      extract: JSON.stringify({ fields: { ...fields, description: cand(blob) } }),
      plan: planJson(),
    });
    const trapped = await convertCharacter(blob, hostile);
    expect(fieldText(trapped.fields.description.value)).not.toContain("[character");
    expect(fieldText(trapped.fields.personality.value)).toBe("She trusts nobody and counts exits.");

    const fromJson = createMockLlm({
      extract: JSON.stringify({ fields }),
      plan: planJson(),
    });
    const v2 = await convertCharacter(fixture("blob_v2.json"), fromJson);
    expect(fieldText(v2.fields.name.value)).toBe("Mara Voss");
  });

  it("7 overwrite leaves creator and character_version untouched", async () => {
    const card = createEmptyCard();
    lockAll(card);
    writeField(card, "creator", "Ada", { locked: true, useAsContext: false, origin: "manual" });
    writeField(card, "character_version", "2.3.1", { locked: true, useAsContext: false, origin: "manual" });
    const llm = createMockLlm({
      plan: planJson(),
      audit: JSON.stringify({ findings: [] }),
    });
    const result = await generateCard(card, { llm, planMode: "always" });
    expect(fieldText(result.card.fields.creator.value)).toBe("Ada");
    expect(fieldText(result.card.fields.character_version.value)).toBe("2.3.1");
  });

  it("8 bleed catches a duplicated stage ladder", () => {
    const card = createEmptyCard();
    const line = "Stage 1: she draws the knife and waits by the door tonight.";
    writeField(card, "scenario", line, { locked: false, useAsContext: true, origin: "generated" });
    writeField(card, "system_prompt", line, { locked: false, useAsContext: true, origin: "generated" });
    const gate = validateBleed(card);
    expect(gate.pass).toBe(false);
    expect(gate.findings[0].validator).toBe("bleed");
  });

  it("9 a fabricated audit quote fails quotes and is dropped", async () => {
    const card = createEmptyCard();
    lockAll(card);
    writeField(card, "scenario", "The dock is quiet at noon.", { locked: true, useAsContext: true, origin: "manual" });
    writeField(card, "first_mes", "Noon sun glares off the water.", { locked: true, useAsContext: true, origin: "manual" });
    const calls: string[] = [];
    const llm = createMockLlm({
      plan: planJson(),
      audit: JSON.stringify({
        findings: [{
          a: "scenario",
          b: "first_mes",
          kind: "timeline",
          quoteA: "3am",
          quoteB: "noon",
          fix: "align the clock",
        }],
      }),
      repair: (req: LlmRequest) => {
        calls.push(req.stage);
        expect(req.messages.map((m) => m.content).join("\n")).not.toContain("<<TIER_A>>");
        return JSON.stringify({
          field: "scenario",
          patchedText: "The dock is quiet at noon.",
          changed: true,
        });
      },
    });
    await generateCard(card, { llm });
    expect(calls).not.toContain("repair");
    expect(readEvents().some((e) => e.name === "validator.fail" && e.payload.validator === "quotes")).toBe(true);
  });

  it("audit repairs a contradiction when both quotes are real", async () => {
    const card = createEmptyCard();
    lockAll(card);
    writeField(card, "scenario", "The dock is quiet at 3am.", { locked: true, useAsContext: true, origin: "manual" });
    writeField(card, "first_mes", "Noon sun glares off the water.", { locked: true, useAsContext: true, origin: "manual" });
    let audits = 0;
    const calls: string[] = [];
    const llm = createMockLlm({
      plan: planJson(),
      audit: () => {
        audits += 1;
        if (audits > 1) return JSON.stringify({ findings: [] });
        return JSON.stringify({
          findings: [{
            a: "scenario",
            b: "first_mes",
            kind: "timeline",
            quoteA: "3am",
            quoteB: "Noon sun",
            fix: "move the dock to noon",
          }],
        });
      },
      repair: () => {
        calls.push("repair");
        return JSON.stringify({
          field: "scenario",
          patchedText: "The dock is quiet at noon.",
          changed: true,
        });
      },
    });
    await generateCard(card, { llm });
    expect(calls).toContain("repair");
    expect(fieldText(card.fields.scenario.value)).toBe("The dock is quiet at noon.");
    expect(readEvents().some((e) => e.name === "validator.fail" && e.payload.validator === "quotes")).toBe(false);
  });

  it("10 budget at 100% passes and 101% regenerates", async () => {
    const budget = FIELD_REGISTRY.description.budgetTokens;
    const exact = textOfTokenLength(budget);
    expect(countTokens(exact)).toBe(budget);
    expect(budgetPasses(countTokens(exact), budget)).toBe(true);
    const over = textOfTokenLength(Math.ceil(budget * 1.01));
    expect(countTokens(over) / budget).toBeGreaterThan(1);
    expect(budgetPasses(countTokens(over), budget)).toBe(false);

    const card = createEmptyCard({ runMode: "staged" });
    const calls: string[] = [];
    const llm = createMockLlm({
      description: (req) => {
        calls.push(req.messages.map((m) => m.content).join("\n"));
        const joined = calls[calls.length - 1];
        return joined.includes("tighten") ? "A tired archivist keeps one brass key." : over;
      },
      repair: JSON.stringify({ field: "description", patchedText: over, changed: false }),
    });
    const result = await generateField(card, "description", envFor(llm));
    expect(result.status).toBe("filled");
    expect(calls.some((c) => c.includes("tighten"))).toBe(true);
    expect(countTokens(fieldText(card.fields.description.value))).toBeLessThanOrEqual(budget);
  });

  it("11 balancer closes an odd star at the clause end", () => {
    expect(balanceMarkdown(fixture("markdown_broken.txt").trim())).toBe("She *leans in and waits*.");
  });

  it("12 export blocks a UI label in creator_notes", () => {
    const card = createEmptyCard();
    writeField(
      card,
      "creator_notes",
      "Intended user: adults who want a slow scene.\nPress the New Chat button to begin.",
      { locked: false, useAsContext: true, origin: "generated" },
    );
    const result = exportCard(card);
    expect(result.blocked).toBe(true);
    expect(result.reasons.some((r) => r.validator === "jargon" && r.field === "creator_notes")).toBe(true);
    expect(result.envelope).toBeUndefined();
    expect(readEvents().some((e) => e.name === "export.blocked")).toBe(true);
    const payload = JSON.stringify(readEvents());
    expect(payload).not.toContain("New Chat button");
  });

  it("13 skips group_only_greetings when groupCard is false", async () => {
    const card = createEmptyCard({ groupCard: false });
    lockAll(card);
    const stages: string[] = [];
    const llm = createMockLlm({
      plan: (req) => {
        stages.push(req.stage);
        return planJson();
      },
      audit: (req) => {
        stages.push(req.stage);
        return JSON.stringify({ findings: [] });
      },
      group_only_greetings: () => {
        stages.push("group_only_greetings");
        return JSON.stringify({ items: ["hi"] });
      },
    });
    await generateCard(card, { llm });
    expect(stages).not.toContain("group_only_greetings");
    expect(JSON.parse(fixture("group_card.json")).meta.groupCard).toBe(true);
  });

  it("compiles every schema strict and dry-run prints a contract per stage", () => {
    expect(compileAll()).toHaveLength(7);
    expect(validateSchema("greetings", { items: ["hi"] }).pass).toBe(true);
    expect(validateSchema("greetings", { items: [1] }).pass).toBe(false);
    expect(validateSchema("plan", {}).pass).toBe(false);
    expect(validateSchema("card", { spec: "chara_card_v3", spec_version: "3.0", data: {} }).pass).toBe(false);
    const card = createEmptyCard();
    writeField(card, "name", "Mara", { locked: true, useAsContext: true, origin: "manual" });
    const printed = dryRun(card);
    expect(printed.description).toContain("TARGET: description");
    expect(printed.description).toContain("MUST COVER:");
    expect(printed.description).toContain("MUST NOT:");
    expect(printed.description).toContain("LENGTH: 300-360 words, hard cap 2200 characters.");
    expect(printed.description).not.toContain("900-1100");
    expect(printed.personality).toContain("performing a tell; name and explain only");
    expect(printed.personality).not.toContain("explaining a tell; perform it and move on");
    expect(printed.description).toContain("explaining a tell; perform it and move on");
    expect(printed.system_prompt).toContain("listing the full inventory; at most one tell per rule");
    expect(printed.post_history_instructions).toContain("naming any tell");
    expect(printed.creator_notes).toContain("facts.relationship_status");
    expect(printed.nickname).toContain("ambiguous to TTS");
    expect(printed.description).toContain("POV:");
    expect(printed.description).toContain("BUDGET:");
    expect(printed.description).toContain("body, wardrobe, habitual mannerisms, history, current life circumstances");
    for (const [field, text] of Object.entries(printed)) {
      expect(targetIsExcluded(text, field as FieldName)).toBe(true);
    }
  });

  it("cost cap stops the walk", async () => {
    const card = createEmptyCard();
    lockAll(card);
    card.fields.description.policy.locked = false;
    card.fields.personality.policy.locked = false;
    const stages: string[] = [];
    const llm = createMockLlm({
      plan: (req) => {
        stages.push(req.stage);
        return planJson();
      },
      description: (req) => {
        stages.push(req.stage);
        return "A short coat and a scar through one brow.";
      },
      personality: (req) => {
        stages.push(req.stage);
        return "She counts exits and trusts slowly.";
      },
      audit: (req) => {
        stages.push(req.stage);
        return JSON.stringify({ findings: [] });
      },
    }, 0.05);
    const result = await generateCard(card, { llm });
    expect(result.costAborted).toBe(true);
    expect(result.costUSD).toBeGreaterThan(0.06);
    expect(stages).not.toContain("personality");
  });

  it("cold start generates name, nickname, and tags, and keeps the plan", async () => {
    const card = createEmptyCard();
    const control = { aborted: false };
    const stages: string[] = [];
    const llm = createMockLlm({
      plan: planJson({
        ownership: { description: "the scar" },
        contradictions: [{ a: "scenario", b: "first_mes", kind: "timeline", quoteA: "3am", quoteB: "noon" }],
        directives: ["Keep the scar in description."],
      }),
      name: () => {
        stages.push("name");
        return "Mara Voss";
      },
      nickname: () => {
        stages.push("nickname");
        return "Mara";
      },
      tags: () => {
        stages.push("tags");
        return JSON.stringify({ tags: ["noir", "pier"], character_version: "9.9.9" });
      },
      description: (req) => {
        stages.push("description");
        const user = req.messages.map((m) => m.content).join("\n");
        expect(user).toContain("OWNERSHIP:");
        expect(user).toContain("habitual mannerisms");
        expect(user).toContain("the scar");
        expect(user).toContain("<<PLAN>>");
        expect(user).toContain("3am");
        control.aborted = true;
        return "A scar through the left brow.";
      },
    });
    const result = await generateCard(card, { llm, control });
    expect(stages).toEqual(["name", "nickname", "tags", "description"]);
    expect(fieldText(result.card.fields.name.value)).toBe("Mara Voss");
    expect(fieldText(result.card.fields.nickname.value)).toBe("Mara");
    expect(result.card.fields.tags.value).toEqual(["noir", "pier"]);
    expect(result.card.fields.name.policy.locked).toBe(true);
    expect(result.card.fields.tags.policy.locked).toBe(true);
    expect(result.directives).toContain("Keep the scar in description.");
    expect(result.aborted).toBe(true);
    expect(result.status).toBe("ok");
  });

  it("retries a bad plan once, then aborts plan-failed without writing fields", async () => {
    const card = createEmptyCard();
    const stages: string[] = [];
    let plans = 0;
    const llm = createMockLlm({
      plan: () => {
        plans += 1;
        stages.push("plan");
        return "{";
      },
      name: () => {
        stages.push("name");
        return "Mara";
      },
    });
    const failed = await generateCard(card, { llm });
    expect(plans).toBe(2);
    expect(stages).toEqual(["plan", "plan"]);
    expect(failed.status).toBe("plan-failed");
    expect(failed.aborted).toBe(true);
    expect(isEmptyValue(failed.card.fields.name.value)).toBe(true);

    let retry = 0;
    const control = { aborted: false };
    const second = createMockLlm({
      plan: () => {
        retry += 1;
        return retry === 1 ? "not json" : planJson();
      },
      name: () => {
        control.aborted = true;
        return "Mara Voss";
      },
    });
    const written = await generateCard(createEmptyCard(), { llm: second, control });
    expect(retry).toBe(2);
    expect(written.status).toBe("ok");
    expect(fieldText(written.card.fields.name.value)).toBe("Mara Voss");
  });

  it("injects tells, beats, and voice rules into the field that owns them", async () => {
    const card = createEmptyCard();
    const seen: Record<string, string> = {};
    const capture = (field: string) => (req: LlmRequest) => {
      seen[field] = req.messages.map((m) => m.content).join("\n");
      const bodies: Record<string, string> = {
        personality: "She keeps answers short and watches the door.",
        first_mes: "She sets the crate down.\n\n\"State the hour.\"",
        scenario: "The pier is empty at dusk and the crate sits between them.",
        system_prompt: "Speak in short sentences. Offer no comfort. Name the object in hand.",
        post_history_instructions: "Keep the sentences short.\nLeave the next move open.\nDo not restate the scene.",
      };
      return bodies[field];
    };
    const llm = createMockLlm({
      personality: capture("personality"),
      first_mes: capture("first_mes"),
      scenario: capture("scenario"),
      system_prompt: capture("system_prompt"),
      post_history_instructions: capture("post_history_instructions"),
    });
    const env = {
      ...envFor(llm),
      tells: ["watches the door", "answers in five words", "touches the crate"],
      beats: { inciting: "the crate shifts", opening: "she asks for the hour" },
      voice_rules: ["short sentences", "no comfort", "name the object"],
      ownership: { personality: "she trusts slowly" } as PlanRecord["ownership"],
    };
    await generateField(card, "personality", env);
    await generateField(card, "first_mes", env);
    await generateField(card, "scenario", env);
    await generateField(card, "system_prompt", env);
    await generateField(card, "post_history_instructions", env);
    expect(seen.personality).toContain("TELL INVENTORY (use all of these):\nwatches the door\nanswers in five words\ntouches the crate");
    expect(seen.personality).toContain("temperament");
    expect(seen.personality).toContain("she trusts slowly");
    expect(seen.first_mes).toContain("BEAT:\nthe crate shifts\nshe asks for the hour");
    expect(seen.scenario).toContain("ALREADY WRITTEN — DO NOT RESTAGE:\nthe crate shifts");
    expect(seen.scenario).not.toContain("she asks for the hour");
    expect(seen.system_prompt).toContain("VOICE RULES (tells live in personality; do not restate them):\nshort sentences\nno comfort\nname the object");
    expect(seen.post_history_instructions).toContain("VOICE RULES (tells live in personality; do not restate them):");
    const named = createMockLlm({
      name: (req) => {
        seen.name = req.messages.map((m) => m.content).join("\n");
        return "Mara";
      },
    });
    await generateField(createEmptyCard(), "name", envFor(named));
    expect(seen.name).toContain("MUST COVER: the character's display name");
  });

  it("greeting budget is per item and array repair keeps paragraphs", async () => {
    const card = createEmptyCard({ runMode: "staged" });
    const item = textOfTokenLength(200);
    writeField(card, "alternate_greetings", [item, item, item], { locked: false, useAsContext: true, origin: "generated" });
    const gate = validateWrittenField(card, "alternate_greetings", countTokens(fieldText(card.fields.alternate_greetings.value)));
    expect(gate.findings.some((f) => f.validator === "budget")).toBe(false);
    writeField(card, "alternate_greetings", [textOfTokenLength(301)], { locked: false, useAsContext: true, origin: "generated" });
    const over = validateWrittenField(card, "alternate_greetings", 301);
    expect(over.findings.some((f) => f.validator === "budget")).toBe(true);

    const patched = "<<ITEM 1>>\nRain on the pier.\n\nShe waits by the crate.\n<<ITEM 2>>\nNoon sun. She does not wave.";
    const llm = createMockLlm({
      repair: JSON.stringify({ field: "alternate_greetings", patchedText: patched, changed: true }),
    });
    const repaired = await repairField(card, "alternate_greetings", {
      validator: "audit",
      field: "alternate_greetings",
      blocking: true,
      message: "split the greetings",
    }, envFor(llm));
    expect(repaired).toBe(true);
    const items = card.fields.alternate_greetings.value as string[];
    expect(items).toHaveLength(2);
    expect(items[0]).toContain("Rain on the pier.");
    expect(items[0]).toContain("She waits by the crate.");
  });

  it("plan digest serializes arrays with item markers", async () => {
    const card = createEmptyCard();
    lockAll(card);
    writeField(card, "alternate_greetings", ["Rain on the pier.\n\nShe waits.", "Noon sun."], {
      locked: true,
      useAsContext: true,
      origin: "manual",
    });
    let user = "";
    const llm = createMockLlm({
      plan: (req) => {
        user = req.messages.map((m) => m.content).join("\n");
        return planJson();
      },
      audit: JSON.stringify({ findings: [] }),
    });
    await generateCard(card, { llm });
    expect(user).toContain("<<ITEM 1>>");
    expect(user).toContain("Rain on the pier.");
    expect(user).toContain("She waits.");
    expect(user).not.toContain("Rain on the pier.\n\nShe waits.\nNoon sun.");
  });

  it("still over budget after regenerate is truncated instead of blocked", async () => {
    const budget = FIELD_REGISTRY.description.budgetTokens;
    const over = textOfTokenLength(Math.ceil(budget * 1.01));
    const card = createEmptyCard({ runMode: "staged" });
    const llm = createMockLlm({
      description: () => over,
      repair: JSON.stringify({ field: "description", patchedText: over, changed: false }),
    });
    const result = await generateField(card, "description", envFor(llm));
    expect(result.status).toBe("filled");
    expect(countTokens(fieldText(card.fields.description.value))).toBeLessThanOrEqual(budget);
  });

  it("prices fresh input at $0.165 and does not cache the system prompt on the first call", () => {
    expect(priceUSD(1_000_000, 0, 0)).toBeCloseTo(0.165);
    expect(priceUSD(0, 1_000_000, 0)).toBeCloseTo(0.55);
    expect(priceUSD(1_000_000, 0, 1_000_000)).toBeCloseTo(0.033);
    const req = buildRequest({
      route: routeFor("name"),
      stage: "name",
      user: "Name the archivist.",
      cardId: "cost",
      attempt: 1,
    });
    const res = { content: "Mara", provider: "venice", inputTokens: 0, outputTokens: 0, cachedTokens: 99, costUSD: 0 };
    const first = withMeasuredCost({ ...req, systemCacheHit: false }, res);
    const second = withMeasuredCost({ ...req, systemCacheHit: true }, res);
    expect(first.cachedTokens).toBe(0);
    expect(second.cachedTokens).toBeGreaterThan(0);
    expect(first.costUSD).toBeGreaterThan(second.costUSD);
  });

  it("escalation keeps DeepSeek reasoning on", () => {
    const route = escalatedRoute(routeFor("description"));
    expect(route?.model).toBe("deepseek-v4-1-flash-1017-uncensored");
    expect(route?.temperature).toBe(0.35);
    expect(route?.reasoningEffort).toBe("high");
  });

  it("export requires a name and a schema-valid card", () => {
    const empty = createEmptyCard();
    const blocked = exportCard(empty);
    expect(blocked.blocked).toBe(true);
    expect(blocked.reasons.some((r) => r.field === "name")).toBe(true);

    const card = createEmptyCard();
    writeField(card, "name", "Mara Voss", { locked: true, useAsContext: true, origin: "manual" });
    writeField(card, "description", "A wool coat, a scar through one brow, and a habit of counting exits.", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    writeField(card, "personality", "Wary, patient, and slow to trust.", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    writeField(card, "scenario", "Rain hits an empty pier at dusk, with a crate between two figures.", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    writeField(card, "first_mes", "She sets one hand on the crate.\n\n\"State the hour.\"", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    writeField(card, "mes_example", "<START>\n{{user}}: Who waits?\n{{char}}: Count the exits.\n<START>\n{{user}}: The hour is late.\n{{char}}: Then start with the date.", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    writeField(card, "creator_notes", "Intended user: adults who want a slow scene.", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    const ok = exportCard(card);
    expect(ok.blocked).toBe(false);
    expect(ok.envelope?.data.name).toBe("Mara Voss");

    writeField(card, "character_version", "nope", { locked: true, useAsContext: false, origin: "manual" });
    const badVersion = exportCard(card);
    expect(badVersion.blocked).toBe(true);
    expect(badVersion.reasons.some((r) => r.validator === "semver")).toBe(true);
  });

  it("description does not run the jargon denylist", () => {
    const card = createEmptyCard();
    writeField(card, "description", "Press the New Chat button to meet her.", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    const gate = validateWrittenField(card, "description", countTokens("Press the New Chat button to meet her."));
    expect(gate.findings.some((f) => f.validator === "jargon")).toBe(false);
  });

  it("personality allows when, and blocks you", () => {
    const card = createEmptyCard();
    writeField(card, "personality", "She waits when the room goes quiet.", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    expect(validateWrittenField(card, "personality", 20).pass).toBe(true);
    writeField(card, "personality", "She tells you to wait.", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    const blocked = validateWrittenField(card, "personality", 20);
    expect(blocked.findings.some((f) => f.validator === "agency")).toBe(true);
  });

  it("structural gates catch a name, second person, an empty ref, overlap, repeated phrasing, and a long reminder", () => {
    const card = createEmptyCard();
    writeField(card, "name", "Relay", { locked: true, useAsContext: true, origin: "manual" });
    writeField(card, "description", "Relay keeps a copper coil in one pocket.", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    expect(validateWrittenField(card, "description", 20).findings.some((f) => f.validator === "macro")).toBe(true);

    writeField(card, "description", "{{user}}: Relay keeps the coil.\nA copper coil sits in one pocket.", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    expect(validateWrittenField(card, "description", 20).findings.some((f) => f.validator === "macro")).toBe(false);

    writeField(card, "scenario", "You stand in the bay.", { locked: false, useAsContext: true, origin: "generated" });
    expect(validateWrittenField(card, "scenario", 20).findings.some((f) => f.validator === "pov")).toBe(true);

    writeField(card, "first_mes", "She looks up. \"You dropped the coil.\"", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    expect(validateWrittenField(card, "first_mes", 20).findings.some((f) => f.validator === "pov")).toBe(false);
    writeField(card, "first_mes", "She looks up. You dropped the coil.", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    expect(validateWrittenField(card, "first_mes", 20).findings.some((f) => f.validator === "pov")).toBe(true);

    writeField(card, "system_prompt", "Use the personality field for temper.", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    expect(validateWrittenField(card, "system_prompt", 20).findings.some((f) => f.validator === "refs")).toBe(true);

    const shared = "The copper coil hums beside the open hatch.";
    writeField(card, "first_mes", shared, { locked: false, useAsContext: true, origin: "generated" });
    writeField(card, "scenario", shared, { locked: false, useAsContext: true, origin: "generated" });
    expect(validateWrittenField(card, "scenario", 20).findings.some((f) => f.validator === "overlap")).toBe(true);

    const phrase = "alpha bravo charlie delta echo foxtrot";
    writeField(card, "description", phrase, { locked: false, useAsContext: true, origin: "generated" });
    writeField(card, "personality", phrase, { locked: false, useAsContext: true, origin: "generated" });
    expect(validateWrittenField(card, "personality", 20).findings.some((f) => f.validator === "ngram")).toBe(true);

    writeField(card, "post_history_instructions", "one\ntwo\nthree\nfour\nfive", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    expect(validateWrittenField(card, "post_history_instructions", 20).findings.some((f) => f.validator === "phi")).toBe(true);
    writeField(card, "post_history_instructions", "- one\n- two\n- three\n- four", {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    expect(validateWrittenField(card, "post_history_instructions", 20).findings.some((f) => f.validator === "phi")).toBe(true);
  });

  it("keeps the last attempt when a field stays blocked", async () => {
    const card = createEmptyCard();
    writeField(card, "name", "Relay", { locked: true, useAsContext: true, origin: "manual" });
    const llm = createMockLlm({
      description: "You stand beside the hatch.",
      repair: JSON.stringify({ field: "description", patchedText: "You stand beside the hatch.", changed: false }),
    });
    const result = await generateField(card, "description", envFor(llm));
    expect(result.status).toBe("blocked");
    expect(fieldText(card.fields.description.value)).toContain("beside the hatch");
  });

  it("replaces a literal name with {{char}} except on a {{user}} line", async () => {
    const card = createEmptyCard();
    writeField(card, "name", "Vesper", { locked: true, useAsContext: true, origin: "manual" });
    const llm = createMockLlm({
      description: "Vesper keeps the hatch key.\n{{user}}: Vesper lied.",
    });
    await generateField(card, "description", envFor(llm));
    const text = fieldText(card.fields.description.value);
    expect(text).toContain("{{char}} keeps the hatch key.");
    expect(text).toContain("{{user}}: Vesper lied.");
    expect(text.split("\n")[0]).not.toContain("Vesper");
  });

  it("strips a leading {{original}} on write and prepends it once on export", async () => {
    const card = createEmptyCard();
    writeField(card, "name", "Mara Voss", { locked: true, useAsContext: true, origin: "manual" });
    writeField(card, "description", "A wool coat and a scar through one brow.", { locked: false, useAsContext: true, origin: "generated" });
    writeField(card, "personality", "Wary, patient, and slow to trust.", { locked: false, useAsContext: true, origin: "generated" });
    writeField(card, "scenario", "Rain hits an empty pier at dusk.", { locked: false, useAsContext: true, origin: "generated" });
    writeField(card, "first_mes", "She sets one hand on the crate.\n\n\"State the hour.\"", { locked: false, useAsContext: true, origin: "generated" });
    writeField(card, "mes_example", "<START>\n{{user}}: Who waits?\n{{char}}: Count the exits.\n<START>\n{{user}}: The hour is late.\n{{char}}: Then start with the date.", { locked: false, useAsContext: true, origin: "generated" });
    writeField(card, "creator_notes", "Intended user: adults who want a slow scene.", { locked: false, useAsContext: true, origin: "generated" });
    writeField(card, "post_history_instructions", "{{original}}\nKeep the voice short.", { locked: false, useAsContext: true, origin: "generated" });
    const llm = createMockLlm({
      system_prompt: "{{original}}\nPlay the voice and stop.",
    });
    await generateField(card, "system_prompt", envFor(llm));
    expect(fieldText(card.fields.system_prompt.value)).toBe("Play the voice and stop.");
    const exported = exportCard(card);
    expect(exported.blocked).toBe(false);
    expect(exported.envelope?.data.system_prompt).toBe("{{original}}\nPlay the voice and stop.");
    expect(exported.envelope?.data.post_history_instructions).toBe("{{original}}\nKeep the voice short.");
    expect(fieldText(card.fields.system_prompt.value)).not.toContain("{{original}}");
    expect(fieldText(card.fields.post_history_instructions.value)).toBe("{{original}}\nKeep the voice short.");
  });

  it("aborts a blurred plan as plan-invalid and does not write fields", async () => {
    const dup = planJson({ ownership: { description: "the scar", personality: "the scar" } });
    let plans = 0;
    const llm = createMockLlm({
      plan: () => {
        plans += 1;
        return dup;
      },
      name: () => "Mara",
    });
    const failed = await generateCard(createEmptyCard(), { llm });
    expect(plans).toBe(2);
    expect(failed.status).toBe("plan-invalid");
    expect(failed.aborted).toBe(true);
    expect(isEmptyValue(failed.card.fields.name.value)).toBe(true);
  });

  it("blocks a nickname that repeats the name", () => {
    const card = createEmptyCard();
    writeField(card, "name", "Rae", { locked: true, useAsContext: true, origin: "manual" });
    writeField(card, "nickname", "rae", { locked: false, useAsContext: true, origin: "generated" });
    expect(validateWrittenField(card, "nickname", 1).findings.some((f) => f.message === "nickname duplicates name")).toBe(true);
    writeField(card, "nickname", "Ray", { locked: false, useAsContext: true, origin: "generated" });
    expect(validateWrittenField(card, "nickname", 1).findings.some((f) => f.validator === "nickname")).toBe(false);
  });

  it("blocks an alternate greeting that repeats the opener or another greeting", () => {
    const card = createEmptyCard();
    const line = "The closet door clicks shut behind them.";
    writeField(card, "first_mes", line, { locked: false, useAsContext: true, origin: "generated" });
    writeField(card, "alternate_greetings", [line, "Rain ticks on a distant roof."], { locked: false, useAsContext: true, origin: "generated" });
    expect(validateWrittenField(card, "alternate_greetings", 20).findings.some((f) => f.validator === "overlap")).toBe(true);
    writeField(card, "first_mes", "A kettle clicks off in the next room.", { locked: false, useAsContext: true, origin: "generated" });
    writeField(card, "alternate_greetings", ["Rain ticks on a distant roof.", "Rain ticks on a distant roof."], { locked: false, useAsContext: true, origin: "generated" });
    expect(validateWrittenField(card, "alternate_greetings", 20).findings.some((f) => f.message === "alternate_greetings repeat a sentence")).toBe(true);
  });

  it("keeps a late response on its own run when another card finishes", async () => {
    const card = createEmptyCard({ runMode: "staged" });
    lockAll(card);
    writeField(card, "name", "Mara", { locked: true, useAsContext: true, origin: "manual" });
    writeField(card, "description", "Kept sentence about the dock.", { locked: false, useAsContext: true, origin: "manual" });
    let release: (value: string) => void = () => {};
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    let started = false;
    const llm: LlmClient = async (req) => {
      if (req.stage === "description") {
        started = true;
        const content = await gate;
        const response: LlmResponse = { content, provider: "mock", inputTokens: 1, outputTokens: 1, cachedTokens: 0, costUSD: 0 };
        return response;
      }
      if (req.stage === "audit") {
        const response: LlmResponse = {
          content: JSON.stringify({ findings: [] }),
          provider: "mock",
          inputTokens: 1,
          outputTokens: 1,
          cachedTokens: 0,
          costUSD: 0,
        };
        return response;
      }
      throw new Error(`unexpected stage ${req.stage}`);
    };
    const pending = generateCard(card, { llm, planMode: "off" });
    for (let i = 0; i < 50 && !started; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toBe(true);
    const other = createEmptyCard({ runMode: "staged" });
    lockAll(other);
    writeField(other, "description", "The other card stays on the dock.", { locked: true, useAsContext: true, origin: "manual" });
    await generateCard(other, { llm: createMockLlm({ audit: JSON.stringify({ findings: [] }) }), planMode: "off" });
    release("A late sentence about the pier.");
    const result = await pending;
    expect(fieldText(result.card.fields.description.value)).toBe("A late sentence about the pier.");
    expect(fieldText(other.fields.description.value)).toBe("The other card stays on the dock.");
  });

  it("drops a response after its own run has ended", async () => {
    beginRun("run-ended");
    endRun("run-ended");
    const req = buildRequest({
      route: routeFor("description"),
      stage: "description",
      user: "Write one sentence.",
      cardId: "stale",
      attempt: 1,
      runId: "run-ended",
    });
    const llm: LlmClient = async () => ({
      content: "A late sentence.",
      provider: "mock",
      inputTokens: 1,
      outputTokens: 1,
      cachedTokens: 0,
      costUSD: 0,
    });
    await expect(complete(llm, req)).rejects.toBeInstanceOf(StaleRunError);
  });

  it("extends mustCover and shows a fact only to its owner", async () => {
    const card = createEmptyCard();
    let scenario = "";
    const llm = createMockLlm({
      scenario: (req) => {
        scenario = req.messages.map((message) => message.content).join("\n");
        return "The pier is empty at dusk and the crate sits between them.";
      },
    });
    const env = {
      ...envFor(llm),
      facts: {
        ...EMPTY_FACTS,
        relationship_status: "partners who share a lease",
        who_is_present: "Jason is on the couch",
      },
      factOwners: { relationship_status: "description" } as PlanRecord["factOwners"],
    };
    await generateField(card, "scenario", env);
    expect(scenario).not.toContain("relationship_status:");
    expect(scenario).toContain("FACTS ALREADY WRITTEN (do not restate)\nwho_is_present: Jason is on the couch");
  });

  it("refuses a friend name when the protagonist is unnamed, and substitutes the lead when one exists", async () => {
    const unnamed = createEmptyCard();
    let unnamedPrompt = "";
    const refuseLlm = createMockLlm({
      name: (req) => {
        unnamedPrompt = req.messages.map((message) => message.content).join("\n");
        return "Dani";
      },
      repair: JSON.stringify({ field: "name", patchedText: "Dani", changed: true }),
    });
    const refused = await generateField(unnamed, "name", {
      ...envFor(refuseLlm),
      cast: [
        { id: "lead", name: "", role: "protagonist", relationship: "self", present: true, facts: [] },
        { id: "friend", name: "Dani", role: "friend", relationship: "friend", present: false, facts: [] },
      ],
    });
    expect(unnamedPrompt).not.toContain("PROTAGONIST NAME FROM SEED: Dani");
    expect(refused.status).toBe("blocked");
    expect(fieldText(unnamed.fields.name.value).trim()).toBe("");

    const named = createEmptyCard();
    let namedPrompt = "";
    const swapLlm = createMockLlm({
      name: (req) => {
        namedPrompt = req.messages.map((message) => message.content).join("\n");
        return "Dani";
      },
    });
    const swapped = await generateField(named, "name", {
      ...envFor(swapLlm),
      cast: [
        { id: "lead", name: "Maren", role: "protagonist", relationship: "self", present: true, facts: [] },
        { id: "friend", name: "Dani", role: "friend", relationship: "friend", present: false, facts: [] },
      ],
    });
    expect(namedPrompt).toContain("PROTAGONIST NAME FROM SEED: Maren");
    expect(swapped.status).toBe("filled");
    expect(fieldText(named.fields.name.value)).toBe("Maren");
  });

  it("balances each greeting item, including an odd quote in the second", async () => {
    const card = createEmptyCard();
    const llm = createMockLlm({
      alternate_greetings: JSON.stringify({
        items: ["The rain holds.", "She says \"wait", "The door shuts."],
      }),
    });
    const result = await generateField(card, "alternate_greetings", envFor(llm));
    expect(result.status).toBe("filled");
    const items = card.fields.alternate_greetings.value as string[];
    expect(items).toHaveLength(3);
    expect(items[1]).toBe("She says \"wait\"");
    for (const item of items) expect(validateMarkdown("alternate_greetings", item).pass).toBe(true);
  });

  it("caps one-shot greetings per item", () => {
    const card = createEmptyCard({ runMode: "one-shot" });
    writeField(card, "alternate_greetings", ["A".repeat(901)], { locked: false, useAsContext: true, origin: "generated" });
    expect(validateWrittenField(card, "alternate_greetings", 10).findings.some((finding) => finding.validator === "budget")).toBe(true);
    writeField(card, "alternate_greetings", ["A".repeat(400), "B".repeat(400), "C".repeat(400)], {
      locked: false,
      useAsContext: true,
      origin: "generated",
    });
    expect(fieldText(card.fields.alternate_greetings.value).length).toBeGreaterThan(900);
    expect(validateWrittenField(card, "alternate_greetings", 10).findings.some((finding) => finding.validator === "budget")).toBe(false);
  });

  it("rejects a reworded fact that two fields both own", async () => {
    const dup = planJson({ ownership: { description: "The scar.", personality: "a scar" } });
    let plans = 0;
    const llm = createMockLlm({
      plan: () => {
        plans += 1;
        return dup;
      },
      name: () => "Mara",
    });
    const failed = await generateCard(createEmptyCard(), { llm });
    expect(plans).toBe(2);
    expect(failed.status).toBe("plan-invalid");
    expect(isEmptyValue(failed.card.fields.name.value)).toBe(true);
  });

  it("rejects a plan that does not name exactly one protagonist", async () => {
    const dup = planJson({
      cast: [
        { id: "a", name: "Mara", role: "protagonist", relationship: "self", present: false, facts: [] },
        { id: "b", name: "Ivo", role: "protagonist", relationship: "other", present: false, facts: [] },
      ],
    });
    let plans = 0;
    const llm = createMockLlm({
      plan: () => {
        plans += 1;
        return dup;
      },
    });
    const failed = await generateCard(createEmptyCard(), { llm });
    expect(plans).toBe(2);
    expect(failed.status).toBe("plan-invalid");
  });

  it("aborts after scenario when the place is not shared", async () => {
    const card = createEmptyCard();
    lockAll(card);
    card.fields.description.policy.locked = false;
    card.fields.scenario.policy.locked = false;
    card.fields.description.value = "";
    card.fields.scenario.value = "";
    const stages: string[] = [];
    const llm = createMockLlm({
      plan: (req) => {
        stages.push(req.stage);
        return planJson({
          setting: { anchor: "stucco ranch", place: "mesa ranch", time: "night", props: ["couch"], forbidden_nouns: [] },
        });
      },
      description: (req) => {
        stages.push(req.stage);
        return "A wool coat.";
      },
      scenario: (req) => {
        stages.push(req.stage);
        return "Rain on a pier.";
      },
      repair: JSON.stringify({ field: "description", patchedText: "A wool coat.", changed: false }),
    });
    const result = await generateCard(card, { llm });
    expect(stages[0]).toBe("plan");
    expect(stages).toContain("description");
    expect(stages).toContain("scenario");
    expect(stages).not.toContain("audit");
    expect(stages).not.toContain("personality");
    expect(stages.indexOf("description")).toBeLessThan(stages.indexOf("scenario"));
    expect(stages[stages.length - 1]).toBe("scenario");
    expect(result.status).toBe("setting-diverged");
  });

  it("leaves the plan unset when both import attempts fail", async () => {
    const cand = (value: string) => ({ value, confidence: 0.9 });
    let plans = 0;
    const llm = createMockLlm({
      extract: JSON.stringify({
        fields: {
          description: cand("A short coat."),
          personality: cand("She counts exits."),
          scenario: cand("Rain on the pier."),
          first_mes: cand("The crate sits between them."),
          mes_example: cand("<START>\n{{user}}: Who?\n{{char}}: Count the exits."),
          system_prompt: cand("Play her wary."),
          post_history_instructions: cand("Keep her wary."),
          creator_notes: cand("Intended user: noir players."),
        },
      }),
      plan: () => {
        plans += 1;
        return "{";
      },
    });
    const card = await convertCharacter("a loose paragraph about a coat", llm);
    expect(plans).toBe(2);
    expect(card.meta.plan).toBeUndefined();
  });
});

const MESA_SEED = "Dani told her the friend is 22 and shares a Mesa ranch lease with boyfriend Jason Mercer. The stucco ranch holds an eight-week fight camp. Dani is not the lead.";

interface ColdCard {
  name: string;
  nickname: string;
  fact: string;
  tells: string[];
  beats: { inciting: string; opening: string };
  voice: string[];
  directive: string;
  tags: string[];
  description: string;
  personality: string;
  first_mes: string;
  scenario: string;
  greetings: string[];
  mes_example: string;
  system_prompt: string;
  post_history_instructions: string;
  creator_notes: string;
  cast: PlanRecord["cast"];
  setting: PlanRecord["setting"];
}

const COLD_FIXTURES: Record<"relay" | "isolde" | "kenji" | "mesa", ColdCard> = {
  relay: {
    name: "Relay",
    nickname: "Rel",
    fact: "a spare cable loops at one hip",
    tells: ["hatch glass", "behind procedure", "failing part", "checks seal"],
    beats: { inciting: "pressure drops in bay seven", opening: "ask for the fault code" },
    voice: ["short diagnostics", "concrete checks", "no comfort"],
    directive: "Keep the cable in the dossier.",
    tags: ["android", "diagnostic", "orbital", "gantry", "terse", "maintenance", "night-shift", "protocol", "machine", "solo", "pressure", "technical"],
    description: "The copper coils line a humming bulkhead. A glass visor fogs, then clears. A spare cable loops at one hip. {{char}} stands with Ivo on the orbital gantry. The relationship_status: acquaintances, no prior bond.",
    personality: "The unit watches hatch glass during a fault, hides worry behind procedure, names one failing part, and checks seal before any reply.",
    first_mes: "The glove rests on the panel.\n\n\"The fault code is missing.\"",
    scenario: "The midnight shift covers an orbital gantry while pressure falls in a sealed bay. {{char}} waits with Ivo beside the outer door.",
    greetings: [
      "A status lamp flips from amber to red.\n\n\"The service bay is losing air.\"",
      "The visor clears over the rail.\n\n\"The walkway is slick underfoot.\"",
    ],
    mes_example: "<START>\n{{user}}: The lamp is red.\n{{char}}: The outer seal failed on the door.\n<START>\n{{user}}: The hour is late.\n{{char}}: The coil is still intact.",
    system_prompt: "The voice belongs to a maintenance unit who prefers concrete diagnostics and leaves the visitor room to act.",
    post_history_instructions: "The fault is logged before any reply.\nThe answers stay under two sentences.\nThe next check stays open.",
    creator_notes: "Intended user: readers who want a terse machine partner.\nThe unit starts already on duty.",
    cast: [
      { id: "lead", name: "Relay", role: "protagonist", relationship: "self", present: true, facts: [] },
      { id: "partner", name: "Ivo", role: "partner", relationship: "visitor", present: true, facts: [] },
    ],
    setting: { anchor: "spare cable", place: "orbital gantry", time: "midnight", props: ["cable"], forbidden_nouns: ["campus"] },
  },
  isolde: {
    name: "Isolde",
    nickname: "Iss",
    fact: "a locket that stays cold",
    tells: ["cold locket", "empty corridor", "dustless rug", "single memory"],
    beats: { inciting: "frost coats the parlour window", opening: "say the corridor was not empty" },
    voice: ["soft complete sentences", "memory rather than advice", "stop when the question is answered"],
    directive: "Keep the locket in the dossier.",
    tags: ["ghost", "mourning", "manor", "gaslight", "polite", "widow", "frost", "parlour", "victorian", "haunting", "quiet", "lace"],
    description: "The grey silk shows lace cuffs and a locket at the throat. {{char}} stands with Hugh inside a locked parlour. The relationship_status: acquaintances, no prior bond.",
    personality: "The host keeps a cold locket close, mentions an empty corridor, leaves a dustless rug, and shares a single memory.",
    first_mes: "A pale hand sets a teacup on the saucer.\n\n\"The corridor was not empty.\"",
    scenario: "The lamps flicker inside a locked parlour well after dark. The frost coats the inner side of one window. {{char}} and Hugh keep a chair toward the hearth.",
    greetings: [
      "The pane clicks once, then stills.\n\n\"The east stair carried one step.\"",
      "The frost spreads across the dark pane.\n\n\"The warm place is the hearth.\"",
    ],
    mes_example: "<START>\n{{user}}: The stair sounded occupied.\n{{char}}: The guest never arrived at all.\n<START>\n{{user}}: The parlour feels still.\n{{char}}: The chair holds if one sits quietly.",
    system_prompt: "The voice stays soft, offers memory rather than advice, and stops once a question is answered.",
    post_history_instructions: "The voice stays soft and brief.\nOne memory is enough, then a pause.\nThe turn ends before a second loss.",
    creator_notes: "Intended user: readers who want a quiet haunting.\nThe figure is already in the parlour.",
    cast: [
      { id: "lead", name: "Isolde", role: "protagonist", relationship: "self", present: true, facts: [] },
      { id: "partner", name: "Hugh", role: "partner", relationship: "guest", present: true, facts: [] },
    ],
    setting: { anchor: "cold locket", place: "locked parlour", time: "after dark", props: ["locket"], forbidden_nouns: ["campus"] },
  },
  kenji: {
    name: "Kenji",
    nickname: "Ken",
    fact: "a scuffed bag on the desk",
    tells: ["snaps notebook", "insults first", "shows embarrassment", "pulls earbud"],
    beats: { inciting: "club hours end on the roof", opening: "tell the newcomer the other bench is free" },
    voice: ["barb first", "help on the second beat", "no speech"],
    directive: "Keep the bag in the dossier.",
    tags: ["tsundere", "classmate", "rooftop", "modern", "prickly", "school", "banter", "loyal", "city", "after-club", "blazer", "sharp"],
    description: "A wrinkled shirt sits under a school blazer, one earbud still in, and a scuffed satchel on the desk. {{char}} shares a rooftop garden with Mina. The relationship_status: acquaintances, no prior bond.",
    personality: "The student snaps notebook when hours end, insults first, shows embarrassment if noticed, and pulls earbud before helping.",
    first_mes: "A notebook closes on the bench.\n\n\"The other bench is free.\"",
    scenario: "The wind lifts the laundry lines over a rooftop garden once club hours end. {{char}} and Mina pretend the page is interesting.",
    greetings: [
      "The satchel drops onto the bench.\n\n\"The spot was empty a minute ago.\"",
      "The music stops in one ear.\n\n\"The fourth chapter is the one that matters.\"",
    ],
    mes_example: "<START>\n{{user}}: The seat looks free.\n{{char}}: The seat was free a moment ago.\n<START>\n{{user}}: The fourth chapter is confusing.\n{{char}}: The worked example matters more than the notes.",
    system_prompt: "The barbs stay short, help comes second, and kindness shows only after a second ask.",
    post_history_instructions: "The first beat is a barb.\nThe second beat is the help.\nThe turn ends before a speech.",
    creator_notes: "Intended user: readers who want prickly classmate banter.\nThe student is already on the roof.",
    cast: [
      { id: "lead", name: "Kenji", role: "protagonist", relationship: "self", present: true, facts: [] },
      { id: "partner", name: "Mina", role: "partner", relationship: "classmate", present: true, facts: [] },
    ],
    setting: { anchor: "scuffed bag", place: "rooftop garden", time: "after club", props: ["bag"], forbidden_nouns: ["campus"] },
  },
  mesa: {
    name: "Maren",
    nickname: "Marn",
    fact: "a shared lease at the ranch",
    tells: ["caught breath", "neck touch", "early laugh", "flushed jaw"],
    beats: { inciting: "the fight camp starts tonight", opening: "mention the long week" },
    voice: ["warm and specific", "short replies", "leave the choice open"],
    directive: "Keep the ranch in the dossier.",
    tags: ["domestic", "lease", "ranch", "fighter", "night", "couch", "slow", "adult", "home", "private", "warm", "camp"],
    description: "The lease is shared at a mesa ranch after dark. {{char}} keeps the couch for Jason Mercer. The relationship_status: acquaintances, no prior bond.",
    personality: "The woman hides a caught breath, allows a neck touch, gives an early laugh, and shows a flushed jaw in a quiet room.",
    first_mes: "A hand rests on the couch arm.\n\n\"The week already feels long.\"",
    scenario: "The fight camp lasts eight weeks at the mesa ranch. {{char}} and Jason Mercer share the couch in the front room.",
    greetings: [
      "The porch light stays off.\n\n\"The boards are still warm.\"",
      "The bag lands by the door.\n\n\"The early night is the hard one.\"",
    ],
    mes_example: "<START>\n{{user}}: The couch is taken.\n{{char}}: The couch is shared for the camp.\n<START>\n{{user}}: The week feels long.\n{{char}}: The early nights are the quiet ones.",
    system_prompt: "The voice stays warm and specific, and the visitor is left to choose the next move.",
    post_history_instructions: "The lease stays visible in the scene.\nThe replies stay short.\nThe next choice belongs to the visitor.",
    creator_notes: "Intended user: readers who want a slow domestic scene.\nThe two already share the front room.",
    cast: [
      { id: "lead", name: "", role: "protagonist", relationship: "self", present: true, facts: [] },
      { id: "partner", name: "Jason Mercer", role: "partner", relationship: "shares the lease", present: true, facts: [] },
      { id: "friend", name: "Dani", role: "referenced", relationship: "friend of the lead", present: false, facts: [] },
    ],
    setting: { anchor: "stucco ranch", place: "Mesa ranch", time: "night", props: ["couch"], forbidden_nouns: ["campus"] },
  },
};

function coldReplies(key: keyof typeof COLD_FIXTURES, repairs: string[]) {
  const card = COLD_FIXTURES[key];
  return {
    plan: planJson({
      ownership: { description: card.fact },
      tells: [...card.tells],
      beats: card.beats,
      voice_rules: [...card.voice],
      directives: [card.directive],
      factOwners: { relationship_status: "description", who_cheated: "personality" },
      cast: card.cast.map((member) => ({ ...member, facts: [...member.facts] })),
      setting: { ...card.setting, props: [...card.setting.props], forbidden_nouns: [...card.setting.forbidden_nouns] },
    }),
    name: card.name,
    nickname: card.nickname,
    tags: JSON.stringify({ tags: [...card.tags], character_version: "1.0.0" }),
    description: card.description,
    personality: card.personality,
    first_mes: card.first_mes,
    scenario: card.scenario,
    alternate_greetings: JSON.stringify({ items: [...card.greetings] }),
    mes_example: card.mes_example,
    system_prompt: card.system_prompt,
    post_history_instructions: card.post_history_instructions,
    creator_notes: card.creator_notes,
    audit: JSON.stringify({ findings: [] }),
    repair: (req: LlmRequest) => {
      repairs.push(req.messages.map((message) => message.content).join("\n"));
      return JSON.stringify({ field: "description", patchedText: card.description, changed: false });
    },
  };
}

const PROSE_FIELDS: FieldName[] = [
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
];

describe("acceptance cold fixtures", () => {
  for (const mode of ["one-shot", "staged"] as const) {
    for (const key of ["relay", "isolde", "kenji", "mesa"] as const) {
      it(`${key} ${mode} ${key === "mesa" ? "live mock " : ""}passes a full cold run with zero repairs`, async () => {
        const repairs: string[] = [];
        let plans = 0;
        let planUser = "";
        const replies = coldReplies(key, repairs);
        const inner = createMockLlm(replies);
        const seed = key === "mesa" ? MESA_SEED : undefined;
        const llm: LlmClient = async (req) => {
          if (req.stage === "plan") {
            plans += 1;
            planUser = req.messages.map((message) => message.content).join("\n");
          }
          if (req.stage !== "plan" && req.stage !== "audit" && req.attempt > 1) repairs.push(`${req.stage} attempt ${req.attempt}`);
          return inner(req);
        };
        const result = await generateCard(createEmptyCard({ runMode: mode, groupCard: false }), { llm, seed });
        expect(repairs, repairs.join("\n\n")).toEqual([]);
        expect(plans).toBe(1);
        expect(result.status).toBe("ok");
        if (seed) expect(planUser).toContain(`<<SEED>>\n${seed}\n<<END_SEED>>`);
        const failed = result.outcomes.filter((outcome) => outcome.status === "blocked" || outcome.status === "cost");
        expect(failed).toEqual([]);
        const name = fieldText(result.card.fields.name.value).trim();
        for (const field of PROSE_FIELDS) {
          const text = fieldText(result.card.fields[field].value)
            .split("\n")
            .filter((line) => !/\{\{user\}\}\s*:/i.test(line))
            .join("\n");
          if (name) expect(text.toLowerCase(), field).not.toContain(name.toLowerCase());
        }
        const nick = fieldText(result.card.fields.nickname.value).trim();
        expect(nick === "" || nick.toLowerCase() !== name.toLowerCase()).toBe(true);
        for (const field of FIELD_NAMES) {
          expect(fieldText(result.card.fields[field].value), field).not.toContain("{{original}}");
        }
        expect(result.card.meta.groupCard).toBe(false);
        expect(isEmptyValue(result.card.fields.group_only_greetings.value)).toBe(true);
        expect(fieldText(result.card.fields.creator.value).trim().length).toBeGreaterThan(0);
        expect(fieldText(result.card.fields.character_version.value)).toBe("1.0.0");
        const plan = result.card.meta.plan;
        expect(plan).toBeTruthy();
        const partner = plan!.cast.find((member) => member.role === "partner");
        expect(partner?.name).toBeTruthy();
        const desc = fieldText(result.card.fields.description.value);
        const scene = fieldText(result.card.fields.scenario.value);
        for (const word of partner!.name.split(/\s+/)) {
          expect(desc.toLowerCase(), word).toContain(word.toLowerCase());
          expect(scene.toLowerCase(), word).toContain(word.toLowerCase());
        }
        for (const token of placeTokens(plan!.setting.place)) {
          expect(desc.toLowerCase(), token).toContain(token.toLowerCase());
          expect(scene.toLowerCase(), token).toContain(token.toLowerCase());
        }
        for (const noun of plan!.setting.forbidden_nouns) {
          const banned = new RegExp(`\\b${noun}\\b`, "i");
          expect(banned.test(desc), noun).toBe(false);
          expect(banned.test(scene), noun).toBe(false);
        }
        for (const member of plan!.cast.filter((item) => item.present)) {
          const named = member.role === "protagonist"
            ? desc.includes("{{char}}")
            : member.name.split(/\s+/).filter((word) => word.length >= 2).every((word) => new RegExp(`\\b${word}\\b`, "i").test(desc));
          expect(named, member.name || member.role).toBe(true);
        }
        const statusFields = FIELD_NAMES.filter((field) => fieldText(result.card.fields[field].value).includes("relationship_status:"));
        expect(statusFields).toEqual(["description"]);
        for (const tell of plan!.tells) {
          const core = tellCore(tell);
          const hits = PROSE_FIELDS.filter((field) => coreAppears(fieldText(result.card.fields[field].value), core));
          expect(hits, core).toEqual(["personality"]);
        }
        for (const member of plan!.cast.filter((item) => item.role === "referenced")) {
          expect(name.toLowerCase()).not.toBe(member.name.toLowerCase());
        }
        if (mode === "one-shot") {
          for (const field of Object.keys(MODE_BUDGETS["one-shot"]) as (keyof typeof MODE_BUDGETS["one-shot"])[]) {
            expect(fieldText(result.card.fields[field].value).length).toBeLessThanOrEqual(MODE_BUDGETS["one-shot"][field].chars);
          }
        } else {
          for (const field of FIELD_NAMES) {
            expect(countTokens(fieldText(result.card.fields[field].value))).toBeLessThanOrEqual(TOKEN_BUDGETS[field]);
          }
        }
        for (const field of FIELD_NAMES) {
          if (isEmptyValue(result.card.fields[field].value)) continue;
          const gate = validateWrittenField(result.card, field, result.card.fields[field].tokens);
          expect(gate.findings, `${field}: ${gate.findings.map((f) => f.message).join("; ")}`).toEqual([]);
        }
        expect(validateBleed(result.card).pass).toBe(true);
        const exported = exportCard(result.card, { costUSD: result.costUSD });
        expect(exported.reasons).toEqual([]);
        expect(exported.blocked).toBe(false);
        expect(fieldText(result.card.fields.system_prompt.value)).not.toContain("{{original}}");
        expect(exported.envelope?.data.system_prompt.startsWith("{{original}}\n")).toBe(true);
        expect(exported.envelope?.data.post_history_instructions.startsWith("{{original}}\n")).toBe(true);
      });
    }
  }
});
