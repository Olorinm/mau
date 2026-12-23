import type { QuestionAnswers, QuestionPage } from "./question-form.js";

type Scalar = string | number | boolean;
type ScalarType = "string" | "number" | "integer" | "boolean";
type Schema = Record<string, unknown>;
interface Option { value: string; label: string; description?: string }
export interface FormField {
  name: string;
  label: string;
  description?: string;
  type: ScalarType;
  required: boolean;
  options?: Option[];
  initial?: string | string[];
  multiple: boolean;
  min?: number;
  max?: number;
}

function object(value: unknown): value is Schema {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function only(schema: Schema, keys: string[]) {
  return Object.keys(schema).every(key => keys.includes(key));
}
function matches(value: unknown, type: ScalarType): value is Scalar {
  if (type === "integer") return Number.isSafeInteger(value);
  if (type === "number") return Number.isFinite(value);
  return typeof value === type;
}

const choices = ["enum", "oneOf", "anyOf"];
function parseOptions(schema: Schema, type: ScalarType): Option[] | undefined {
  const keys = choices.filter(key => key in schema);
  if (keys.length !== 1) return;
  const values = schema[keys[0]!], names = schema.enumNames;
  if (!Array.isArray(values) || !values.length) return;
  if (names !== undefined && (!Array.isArray(names) || names.length !== values.length || !("enum" in schema))) return;
  const options: Option[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of values.entries()) {
    const option = "enum" in schema ? { const: entry, title: Array.isArray(names) ? names[index] : undefined } : entry;
    if (!object(option) || !only(option, ["const", "title", "description", "type"]) ||
        (option.type !== undefined && option.type !== type) || !matches(option.const, type)) return;
    const value = String(option.const);
    if (!value.trim() || seen.has(value)) return;
    seen.add(value);
    options.push({ value, label: typeof option.title === "string" && option.title || value,
      description: typeof option.description === "string" ? option.description : undefined });
  }
  return options;
}

// Keep schemas with unsupported constraints intact for the JSON editor.
export function formFields(raw: unknown): FormField[] | undefined {
  if (!object(raw) || raw.type !== "object" || !object(raw.properties) ||
      !only(raw, ["type", "properties", "required", "title", "description", "additionalProperties", "$schema"]) ||
      ("additionalProperties" in raw && typeof raw.additionalProperties !== "boolean")) return;
  const { properties, required = [] } = raw;
  if (!Array.isArray(required) || required.some(key => typeof key !== "string" || !Object.hasOwn(properties, key))) return;
  const fields: FormField[] = [];
  for (const [name, field] of Object.entries(properties)) {
    if (!object(field)) return;
    const multiple = field.type === "array";
    const common = ["type", "title", "description", "default"];
    const selection = ["type", ...choices, "enumNames"];
    const allowed = multiple ? ["items", "minItems", "maxItems", "uniqueItems"] : selection;
    if (!only(field, [...common, ...allowed])) return;
    if ("uniqueItems" in field && typeof field.uniqueItems !== "boolean") return;
    const schema = multiple ? field.items : field;
    if (!object(schema) || (multiple && !only(schema, selection))) return;
    // MCP titled multi-select uses items.anyOf without an items.type.
    const { type = "string" } = schema;
    if (type !== "string" && type !== "number" && type !== "integer" && type !== "boolean") return;
    const options = parseOptions(schema, type);
    if (!options && (multiple || schema.type === undefined || "enumNames" in schema || choices.some(key => key in schema))) return;
    const { minItems: min, maxItems: max } = field;
    if (min !== undefined && (typeof min !== "number" || !Number.isInteger(min) || min < 0 || min > (options?.length ?? 0))) return;
    if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max) || max < (min ?? 0))) return;
    const initial = field.default;
    if (initial !== undefined) {
      if (multiple !== Array.isArray(initial)) return;
      const values = Array.isArray(initial) ? initial : [initial];
      if (multiple && (new Set(values).size !== values.length || values.length > (max ?? Infinity))) return;
      if (values.some(v => !matches(v, type) || (options && !options.some(option => option.value === String(v))))) return;
    }
    fields.push({ name, type, multiple, min, max, options, required: required.includes(name),
      label: typeof field.title === "string" ? field.title : name,
      description: typeof field.description === "string" ? field.description : undefined,
      initial: initial === undefined ? undefined : Array.isArray(initial) ? initial.map(String) : String(initial) });
  }
  return fields;
}

export function questionPages(fields: FormField[], multiLabel: string): QuestionPage[] | undefined {
  if (!fields.length || !fields.every(field => /^q\d+(_other)?$/.test(field.name))) return;
  const byName = new Map(fields.map(field => [field.name, field]));
  const pages: QuestionPage[] = [];
  for (const field of fields) {
    if (field.name.endsWith("_other") && byName.has(field.name.slice(0, -6))) continue;
    const other = byName.get(field.name + "_other");
    if (other && (!field.options || other.type !== "string" || other.options || other.required || other.initial)) return;
    if ((!field.options && field.type !== "string") || field.max === 0) return;
    // A required single choice cannot be replaced by a sibling text field.
    if (other && field.required && !field.multiple) return;
    pages.push({
      id: field.name, title: field.label, options: field.options ?? [], multiSelect: field.multiple,
      description: [field.description, field.multiple && multiLabel].filter(Boolean).join(" · "),
      allowCustom: !!other, customId: other?.name, initial: field.initial,
      minSelections: field.min, requireSelection: field.required,
      maxSelections: field.max,
    });
  }
  return pages;
}

export function formContent(fields: FormField[], answers: QuestionAnswers) {
  const entries: [string, Scalar | Scalar[]][] = [];
  for (const field of fields) {
    if (!Object.hasOwn(answers, field.name)) continue;
    const value = answers[field.name];
    if (value === undefined || value === "" || (Array.isArray(value) && !value.length && !field.required)) continue;
    const convert = (v: string) => field.type === "string" ? v : field.type === "boolean" ? v === "true" : Number(v);
    entries.push([field.name, Array.isArray(value) ? value.map(convert) : convert(value)]);
  }
  return Object.fromEntries(entries);
}
