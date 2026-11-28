import { fieldText } from "../domain/card";

/** Swap the card's literal name for {{char}}, except on {{user}}: lines. */
export function sanitizeFieldText(value: string | string[], nameField: { value: string | string[] }): string | string[] {
  const name = fieldText(nameField.value).trim();
  const clean = (text: string) => replaceLiteralName(text, name);
  return Array.isArray(value) ? value.map(clean) : clean(value);
}

function replaceLiteralName(text: string, name: string): string {
  if (!text || name.length < 1) return text;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\\b${escaped}\\b`, "gi");
  return text
    .split("\n")
    .map((line) => (/\{\{user\}\}\s*:/i.test(line) ? line : line.replace(pattern, "{{char}}")))
    .join("\n");
}

export function stripLeadingOriginal(value: string | string[]): string | string[] {
  const strip = (text: string) => text.replace(/^(?:\s*\{\{original\}\}\s*)+/i, "");
  return Array.isArray(value) ? value.map(strip) : strip(value);
}
