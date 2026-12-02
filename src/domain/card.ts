export const SPEC = "chara_card_v3" as const;
export const SPEC_VERSION = "3.0" as const;

export type Origin = "imported_raw" | "generated" | "manual";

export interface FieldPolicy {
  locked: boolean;
  useAsContext: boolean;
  origin: Origin;
}

export interface FieldState {
  value: string | string[];
  policy: FieldPolicy;
  /** Measured with the pipeline tokenizer, not estimated. */
  tokens: number;
  dirty: boolean;
}

export const FIELD_NAMES = [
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
] as const;

export type FieldName = (typeof FIELD_NAMES)[number];

export interface CharacterBook {
  name?: string;
  entries?: unknown[];
  [key: string]: unknown;
}

export interface CardData {
  name: string;
  nickname?: string;
  description: string;
  personality: string;
  scenario: string;
  first_mes: string;
  alternate_greetings: string[];
  group_only_greetings: string[];
  mes_example: string;
  system_prompt: string;
  post_history_instructions: string;
  creator_notes: string;
  creator: string;
  character_version: string;
  tags: string[];
  extensions: Record<string, unknown>;
  creation_date: number;
  modification_date: number;
  character_book?: CharacterBook;
}

export interface PlanFacts {
  relationship_status: string;
  who_cheated: string;
  who_is_present: string;
  who_works_where: string;
  stakes: string;
}

export type CastRole = "protagonist" | "partner" | "rival" | "friend" | "referenced";

export interface CastMember {
  id: string;
  name: string;
  role: CastRole;
  relationship: string;
  present: boolean;
  facts: string[];
}

export interface PlanSetting {
  anchor: string;
  place: string;
  time: string;
  props: string[];
  forbidden_nouns: string[];
}

export interface PlanRecord {
  ownership: Partial<Record<FieldName, string>>;
  tells: string[];
  beats: { inciting: string; opening: string };
  voice_rules: string[];
  contradictions: { a: string; b: string; kind?: string; quoteA: string; quoteB: string; fix?: string }[];
  directives: string[];
  facts: PlanFacts;
  factOwners: Partial<Record<keyof PlanFacts, FieldName>>;
  cast: CastMember[];
  setting: PlanSetting;
}

export const EMPTY_FACTS: PlanFacts = {
  relationship_status: "",
  who_cheated: "",
  who_is_present: "",
  who_works_where: "",
  stakes: "",
};

export const EMPTY_SETTING: PlanSetting = {
  anchor: "",
  place: "",
  time: "",
  props: [],
  forbidden_nouns: [],
};

/** Budget mode. Separate from the builder's whole-card policy mode. */
export type CardRunMode = "one-shot" | "staged";

export interface CardMeta {
  groupCard: boolean;
  realPerson: boolean;
  sourceFormat?: "v1" | "v2" | "wpp" | "raw";
  plan?: PlanRecord;
  /** Defaults to one-shot when a card is created. */
  runMode?: CardRunMode;
}

export interface Card {
  spec: typeof SPEC;
  spec_version: typeof SPEC_VERSION;
  data: CardData;
  /** Runtime sidecar. Source of truth during authoring. Not the export body. */
  fields: Record<FieldName, FieldState>;
  meta: CardMeta;
}

export function fieldText(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value.map((v) => String(v ?? "")).join("\n");
  return String(value ?? "");
}

export function isEmptyValue(value: string | string[] | undefined): boolean {
  if (Array.isArray(value)) return value.every((v) => !String(v ?? "").trim());
  return !String(value ?? "").trim();
}
