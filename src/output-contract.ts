import { redactText } from "./security.js";
import type { StructuredContractError, StructuredContractResult } from "./types.js";

export type { StructuredContractError, StructuredContractResult } from "./types.js";

const MAX_SCHEMA_BYTES = 16_384, MAX_SCHEMA_DEPTH = 8, MAX_SCHEMA_NODES = 128, MAX_PROPERTIES = 64, MAX_ENUM_ITEMS = 64;
const MAX_INPUT_CHARS = 64_000, MAX_PAYLOAD_BYTES = 65_536, MAX_ERRORS = 12, MAX_DATA_BYTES = 32_768;
const MAX_ERROR_PATH = 256, MAX_ERROR_MESSAGE = 300;
const MAX_GUIDANCE_CHARS = MAX_SCHEMA_BYTES, MAX_VALUE_DEPTH = 32, MAX_FENCE_STARTS = 256;

const ALLOWED_KEYWORDS = new Set([
  "type", "properties", "required", "enum", "const", "items", "additionalProperties",
  "minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems", "description", "title",
]);
const FORBIDDEN_KEYWORDS = new Set([
  "$ref", "$defs", "definitions", "pattern", "patternProperties", "allOf", "anyOf", "oneOf",
  "not", "if", "then", "else", "dependentSchemas", "format",
]);
const ALLOWED_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

type PlainObject = Record<string, unknown>;
interface SchemaCheckCtx { errors: string[]; nodes: number; }
interface ValidationCtx { errors: StructuredContractError[]; }

function isPlainObject(value: unknown): value is PlainObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);
const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");
const clip = (text: string, max: number): string => (text.length <= max ? text : text.slice(0, max));
const childPath = (parent: string, key: string): string =>
  IDENT_RE.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;

function jsonEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b) return true;
  if (depth > MAX_VALUE_DEPTH) return false;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => jsonEqual(v, b[i], depth + 1));
  }
  if (typeof a !== "object") return false;
  const left = a as PlainObject, right = b as PlainObject, keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((k) => hasOwn(right, k) && jsonEqual(left[k], right[k], depth + 1));
}
function validateLiteralValue(value: unknown, path: string, errors: string[], depth = 0): void {
  if (depth > MAX_VALUE_DEPTH) { errors.push(`${path}: value nesting depth exceeds ${MAX_VALUE_DEPTH}.`); return; }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) validateLiteralValue(value[i], `${path}[${i}]`, errors, depth + 1);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) { errors.push(`${path}: dangerous prototype key "${key}" is not allowed.`); continue; }
    validateLiteralValue(value[key], childPath(path, key), errors, depth + 1);
  }
}
function checkPair(node: PlainObject, minKey: string, maxKey: string, path: string, errors: string[]): void {
  const min = node[minKey], max = node[maxKey];
  if (typeof min === "number" && typeof max === "number" && Number.isFinite(min) && Number.isFinite(max) && min > max) {
    errors.push(`${path}: ${minKey} (${min}) must be <= ${maxKey} (${max}).`);
  }
}
function validateSchemaNode(node: unknown, path: string, depth: number, ctx: SchemaCheckCtx): void {
  const errors = ctx.errors;
  if (!isPlainObject(node)) { errors.push(`${path}: schema node must be a plain object.`); return; }
  if (depth > MAX_SCHEMA_DEPTH) { errors.push(`${path}: schema nesting depth exceeds ${MAX_SCHEMA_DEPTH}.`); return; }
  if (++ctx.nodes > MAX_SCHEMA_NODES) {
    if (ctx.nodes === MAX_SCHEMA_NODES + 1) errors.push(`Schema exceeds ${MAX_SCHEMA_NODES} nodes.`);
    return;
  }
  for (const key of Object.keys(node)) {
    if (FORBIDDEN_KEYWORDS.has(key)) { errors.push(`${path}: keyword "${key}" is forbidden in outputContract schemas.`); continue; }
    if (!ALLOWED_KEYWORDS.has(key)) { errors.push(`${path}: keyword "${key}" is not supported in outputContract schemas.`); continue; }
    const value = node[key];
    if (key === "type") {
      if (typeof value !== "string" || !ALLOWED_TYPES.has(value)) errors.push(`${path}.type: must be one of ${Array.from(ALLOWED_TYPES).join(", ")}.`);
    } else if (key === "properties") {
      if (!isPlainObject(value)) { errors.push(`${path}.properties: must be a plain object.`); continue; }
      const names = Object.keys(value);
      if (names.length > MAX_PROPERTIES) errors.push(`${path}.properties: has ${names.length} properties (max ${MAX_PROPERTIES}).`);
      for (const name of names) {
        if (DANGEROUS_KEYS.has(name)) errors.push(`${path}.properties: dangerous prototype key "${name}" is not allowed.`);
        else validateSchemaNode(value[name], `${path}.properties.${name}`, depth + 1, ctx);
      }
    } else if (key === "required") {
      if (!Array.isArray(value)) { errors.push(`${path}.required: must be an array of strings.`); continue; }
      for (const item of value) {
        if (typeof item !== "string" || item.length === 0) errors.push(`${path}.required: entries must be non-empty strings.`);
        else if (DANGEROUS_KEYS.has(item)) errors.push(`${path}.required: dangerous prototype key "${item}" is not allowed.`);
      }
    } else if (key === "enum") {
      if (!Array.isArray(value)) errors.push(`${path}.enum: must be an array.`);
      else if (value.length === 0) errors.push(`${path}.enum: must not be empty.`);
      else if (value.length > MAX_ENUM_ITEMS) errors.push(`${path}.enum: has ${value.length} items (max ${MAX_ENUM_ITEMS}).`);
      else value.forEach((item, i) => validateLiteralValue(item, `${path}.enum[${i}]`, errors));
    } else if (key === "const") {
      validateLiteralValue(value, `${path}.const`, errors);
    } else if (key === "items") {
      validateSchemaNode(value, `${path}.items`, depth + 1, ctx);
    } else if (key === "additionalProperties") {
      if (typeof value !== "boolean") errors.push(`${path}.additionalProperties: must be a boolean.`);
    } else if (key === "minLength" || key === "maxLength" || key === "minItems" || key === "maxItems") {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) errors.push(`${path}.${key}: must be a non-negative integer.`);
    } else if (key === "minimum" || key === "maximum") {
      if (typeof value !== "number" || !Number.isFinite(value)) errors.push(`${path}.${key}: must be a finite number.`);
    } else if (key === "description" || key === "title") {
      if (typeof value !== "string") errors.push(`${path}.${key}: must be a string.`);
    }
  }
  const declaredType = typeof node.type === "string" && ALLOWED_TYPES.has(node.type) ? node.type : undefined;
  if (declaredType) {
    if (hasOwn(node, "const") && !matchesType(node.const, declaredType)) {
      errors.push(`${path}.const: value does not match declared type "${declaredType}".`);
    }
    if (Array.isArray(node.enum) && node.enum.length > 0 && !node.enum.some((item) => matchesType(item, declaredType))) {
      errors.push(`${path}.enum: no enum value matches declared type "${declaredType}".`);
    }
  }
  if (hasOwn(node, "const") && Array.isArray(node.enum) && node.enum.length > 0 && !node.enum.some((item) => jsonEqual(item, node.const))) {
    errors.push(`${path}.enum: enum does not include the required const value.`);
  }
  if (node.additionalProperties === false) {
    const props = isPlainObject(node.properties) ? node.properties : {};
    for (const name of Array.isArray(node.required) ? node.required : []) {
      if (typeof name === "string" && !DANGEROUS_KEYS.has(name) && !hasOwn(props, name)) {
        errors.push(`${path}.required: requires "${name}" but properties does not declare it while additionalProperties is false.`);
      }
    }
  }
  checkPair(node, "minLength", "maxLength", path, errors);
  checkPair(node, "minItems", "maxItems", path, errors);
  const min = node.minimum, max = node.maximum;
  if (typeof min === "number" && typeof max === "number" && Number.isFinite(min) && Number.isFinite(max) && min > max) {
    errors.push(`${path}: minimum (${min}) must be <= maximum (${max}).`);
  }
}
export function validateOutputContractSchema(schema: unknown): { ok: true } | { ok: false; errors: string[] } {
  if (!isPlainObject(schema)) return { ok: false, errors: ["outputContract schema must be a plain object."] };
  let serialized: string;
  try {
    const raw = JSON.stringify(schema);
    if (typeof raw !== "string") return { ok: false, errors: ["outputContract schema must be JSON-serializable."] };
    serialized = raw;
  } catch {
    return { ok: false, errors: ["outputContract schema must be JSON-serializable."] };
  }
  if (byteLength(serialized) > MAX_SCHEMA_BYTES) return { ok: false, errors: [`outputContract schema exceeds ${MAX_SCHEMA_BYTES} bytes.`] };
  const errors: string[] = [];
  if (schema.type !== "object") errors.push('outputContract root must declare type: "object".');
  validateSchemaNode(schema, "$", 0, { errors, nodes: 0 });
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
function parseObjectCandidate(raw: string): { value?: PlainObject; error?: string } {
  if (byteLength(raw) > MAX_PAYLOAD_BYTES) return { error: `JSON payload exceeds the ${MAX_PAYLOAD_BYTES}-byte limit.` };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (err) {
    return { error: `Malformed JSON payload: ${err instanceof Error ? err.message : "parse error"}.` };
  }
  return isPlainObject(parsed) ? { value: parsed } : { error: "JSON payload must be an object." };
}
function findBalancedObjects(text: string): string[] {
  const blocks: string[] = [];
  let depth = 0, start = -1, inString = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") { if (depth === 0) start = i; depth++; }
    else if (ch === "}" && depth > 0 && --depth === 0 && start >= 0) { blocks.push(text.slice(start, i + 1)); start = -1; }
  }
  return blocks;
}
function extractFencedJsonBlocks(scan: string): string[] {
  const fenced: string[] = [];
  let pos = 0, starts = 0;
  while (pos < scan.length && starts < MAX_FENCE_STARTS) {
    const start = scan.indexOf("```", pos);
    if (start === -1) break;
    starts++;
    let i = start + 3;
    while (i < scan.length && (scan[i] === " " || scan[i] === "\t")) i++;
    const isJson = scan.slice(i, i + 4).toLowerCase() === "json"
      && (i + 4 >= scan.length || !/[A-Za-z0-9_]/.test(scan[i + 4]!));
    if (!isJson) { pos = start + 3; continue; }
    let j = i + 4;
    while (j < scan.length && (scan[j] === " " || scan[j] === "\t")) j++;
    if (scan[j] === "\r") j += scan[j + 1] === "\n" ? 2 : 1;
    else if (scan[j] === "\n") j++;
    const end = scan.indexOf("```", j);
    if (end === -1) { pos = start + 3; continue; }
    const body = scan.slice(j, end).trim();
    if (body) fenced.push(body);
    pos = end + 3;
  }
  return fenced;
}
function extractJsonObject(scan: string, truncated: boolean): { value?: PlainObject; error?: string } {
  const fenced = extractFencedJsonBlocks(scan);
  const trimmed = scan.trim();
  const candidates = [
    ...fenced.reverse(),
    ...(trimmed.startsWith("{") && trimmed.endsWith("}") ? [trimmed] : []),
    ...findBalancedObjects(scan).reverse(),
  ];
  let lastError: string | undefined;
  for (const raw of candidates) {
    const parsed = parseObjectCandidate(raw);
    if (parsed.value) return parsed;
    lastError = parsed.error;
    if (parsed.error?.includes("byte limit")) return parsed;
  }
  return {
    error: lastError ?? (truncated
      ? `No JSON object found within the last ${MAX_INPUT_CHARS} characters (output may exceed the ${MAX_PAYLOAD_BYTES}-byte payload limit).`
      : "No JSON object found in worker output."),
  };
}
const makeError = (path: string, message: string): StructuredContractError => ({
  path: clip(redactText(path), MAX_ERROR_PATH),
  message: clip(redactText(message), MAX_ERROR_MESSAGE),
});
function contractFailure(path: string, message: string): StructuredContractResult {
  return { ok: false, errors: [makeError(path, message)] };
}
function pushError(ctx: ValidationCtx, path: string, message: string): void {
  if (ctx.errors.length < MAX_ERRORS) ctx.errors.push(makeError(path, message));
}

function collectDangerousKeys(value: unknown, path: string, ctx: ValidationCtx, depth = 0): void {
  if (ctx.errors.length >= MAX_ERRORS) return;
  if (depth > MAX_VALUE_DEPTH) { pushError(ctx, path, `JSON nesting depth exceeds ${MAX_VALUE_DEPTH}.`); return; }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length && ctx.errors.length < MAX_ERRORS; i++) {
      collectDangerousKeys(value[i], `${path}[${i}]`, ctx, depth + 1);
    }
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of Object.keys(value)) {
    if (ctx.errors.length >= MAX_ERRORS) return;
    const nextPath = childPath(path, key);
    if (DANGEROUS_KEYS.has(key)) pushError(ctx, nextPath, `Dangerous prototype key "${key}" is not allowed in JSON payload.`);
    else collectDangerousKeys(value[key], nextPath, ctx, depth + 1);
  }
}
function matchesType(value: unknown, type: string): boolean {
  if (type === "object") return isPlainObject(value);
  if (type === "array") return Array.isArray(value);
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "boolean") return typeof value === "boolean";
  if (type === "null") return value === null;
  return false;
}
function actualType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value === "number" ? "number" : typeof value;
}
function validateValue(value: unknown, schema: PlainObject, path: string, ctx: ValidationCtx): void {
  if (ctx.errors.length >= MAX_ERRORS) return;
  if (typeof schema.type === "string" && !matchesType(value, schema.type)) {
    pushError(ctx, path, `Expected type "${schema.type}", got "${actualType(value)}".`);
    return;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => jsonEqual(item, value))) {
    pushError(ctx, path, "Value must be one of the allowed enum values.");
  }
  if (hasOwn(schema, "const") && !jsonEqual(schema.const, value)) pushError(ctx, path, "Value must equal the required const value.");
  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof schema.minLength === "number" && length < schema.minLength) {
      pushError(ctx, path, `String length ${length} is less than minLength ${schema.minLength}.`);
    }
    if (typeof schema.maxLength === "number" && length > schema.maxLength) {
      pushError(ctx, path, `String length ${length} exceeds maxLength ${schema.maxLength}.`);
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) pushError(ctx, path, `Value ${value} is less than minimum ${schema.minimum}.`);
    if (typeof schema.maximum === "number" && value > schema.maximum) pushError(ctx, path, `Value ${value} exceeds maximum ${schema.maximum}.`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      pushError(ctx, path, `Array length ${value.length} is less than minItems ${schema.minItems}.`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      pushError(ctx, path, `Array length ${value.length} exceeds maxItems ${schema.maxItems}.`);
    }
    if (isPlainObject(schema.items)) {
      for (let i = 0; i < value.length && ctx.errors.length < MAX_ERRORS; i++) validateValue(value[i], schema.items, `${path}[${i}]`, ctx);
    }
  }
  if (!isPlainObject(value)) return;
  const props = isPlainObject(schema.properties) ? schema.properties : undefined;
  for (const name of Array.isArray(schema.required) ? schema.required : []) {
    if (typeof name === "string" && !hasOwn(value, name)) pushError(ctx, childPath(path, name), "Required property is missing.");
  }
  if (props) {
    for (const key of Object.keys(props)) {
      if (hasOwn(value, key) && isPlainObject(props[key])) validateValue(value[key], props[key], childPath(path, key), ctx);
    }
  }
  if (schema.additionalProperties === false) {
    const allowed = new Set(props ? Object.keys(props) : []);
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) pushError(ctx, childPath(path, key), "Additional property is not allowed.");
    }
  }
}
function evaluateOutputContractCore(rawText: string, schema: unknown): StructuredContractResult {
  const schemaCheck = validateOutputContractSchema(schema);
  if (!schemaCheck.ok) return contractFailure("$", `Invalid outputContract schema: ${schemaCheck.errors.join("; ")}`);
  if (typeof rawText !== "string") return contractFailure("$", "Worker output is not text.");
  const trimmed = rawText.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}") && (trimmed.length > MAX_PAYLOAD_BYTES || byteLength(trimmed) > MAX_PAYLOAD_BYTES)) {
    return contractFailure("$", `JSON payload exceeds the ${MAX_PAYLOAD_BYTES}-byte limit.`);
  }
  const truncated = rawText.length > MAX_INPUT_CHARS;
  const extracted = extractJsonObject(truncated ? rawText.slice(-MAX_INPUT_CHARS) : rawText, truncated);
  if (!extracted.value) return contractFailure("$", extracted.error ?? "No JSON object found in worker output.");
  const ctx: ValidationCtx = { errors: [] };
  collectDangerousKeys(extracted.value, "$", ctx);
  if (ctx.errors.length === 0) validateValue(extracted.value, schema as PlainObject, "$", ctx);
  if (ctx.errors.length > 0) return { ok: false, errors: ctx.errors };
  return retainedData(cloneSafe(extracted.value));
}
function retainedData(safe: unknown): StructuredContractResult {
  try {
    if (isPlainObject(safe) && byteLength(JSON.stringify(safe)) <= MAX_DATA_BYTES) return { ok: true, data: safe };
  } catch {
    // Unserializable data is reported as omitted.
  }
  return { ok: true, dataOmitted: true };
}
export function evaluateOutputContract(rawText: string, schema: unknown): StructuredContractResult {
  try {
    return evaluateOutputContractCore(rawText, schema);
  } catch {
    return { ok: false, errors: [{ path: "$", message: "Contract evaluation failed safely." }] };
  }
}
function cloneSafe(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  if (depth > MAX_VALUE_DEPTH) return "[MaxDepth]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => cloneSafe(item, seen, depth + 1));
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as PlainObject)) {
      if (!DANGEROUS_KEYS.has(key)) out[key] = cloneSafe((value as PlainObject)[key], seen, depth + 1);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function boundContractResult(input: StructuredContractResult | undefined): StructuredContractResult | undefined {
  if (!input || typeof input !== "object") return undefined;
  const ok = input.ok === true;
  const out: StructuredContractResult = { ok };
  if (Array.isArray(input.errors)) {
    out.errors = input.errors.slice(0, MAX_ERRORS).flatMap((err) => {
      if (!err || typeof err !== "object") return [];
      const rawPath = typeof err.path === "string" ? err.path : "$";
      const rawMessage = typeof err.message === "string" ? err.message : String(err.message ?? "");
      return [makeError(rawPath, rawMessage)];
    });
  }
  if (ok && isPlainObject(input.data)) Object.assign(out, retainedData(cloneSafe(input.data)));
  else if (ok && input.dataOmitted === true) out.dataOmitted = true;
  return out;
}

function boundedMinItems(schema: PlainObject): number {
  const raw = typeof schema.minItems === "number" && Number.isFinite(schema.minItems) ? Math.max(0, Math.trunc(schema.minItems)) : 0;
  return Math.min(raw, 2);
}

function sampleStringValue(schema: PlainObject): string {
  const rawMin = typeof schema.minLength === "number" && Number.isFinite(schema.minLength)
    ? Math.max(0, Math.trunc(schema.minLength)) : 0;
  const min = Math.min(rawMin, 32);
  const max = typeof schema.maxLength === "number" && Number.isFinite(schema.maxLength)
    ? Math.max(0, Math.trunc(schema.maxLength)) : undefined;
  let value = "...";
  if (value.length < min) value = "x".repeat(min);
  if (max !== undefined && value.length > max) value = max <= 0 ? "" : "x".repeat(Math.min(max, Math.max(min, 1)));
  return value;
}

function sampleNumberValue(schema: PlainObject): number {
  const integer = schema.type === "integer";
  let value = 0;
  if (typeof schema.minimum === "number") {
    value = integer ? Math.ceil(schema.minimum) : schema.minimum;
  }
  if (typeof schema.maximum === "number") {
    const max = integer ? Math.floor(schema.maximum) : schema.maximum;
    if (value > max) value = max;
  }
  return value;
}

function sampleSchemaValue(schema: unknown, depth: number): unknown {
  if (!isPlainObject(schema) || depth > 6) return "...";
  if (hasOwn(schema, "const")) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if (schema.type === "string") return sampleStringValue(schema);
  if (schema.type === "number" || schema.type === "integer") return sampleNumberValue(schema);
  if (schema.type === "boolean") return true;
  if (schema.type === "null") return null;
  if (schema.type === "array") {
    const count = boundedMinItems(schema);
    return Array.from({ length: count }, () => sampleSchemaValue(schema.items, depth + 1));
  }
  if (schema.type === "object" || isPlainObject(schema.properties)) {
    return sampleObjectValue(schema, depth + 1, false);
  }
  return null;
}

function sampleObjectValue(schema: PlainObject, depth: number, includeOptional: boolean): PlainObject {
  const props = isPlainObject(schema.properties) ? schema.properties : {};
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((key): key is string => typeof key === "string")
      : [],
  );
  const names = Object.keys(props);
  const selected = includeOptional || required.size === 0
    ? names
    : names.filter((name) => required.has(name));
  const out: PlainObject = Object.create(null);
  for (const name of selected) {
    const prop = props[name];
    if (isPlainObject(prop) && prop.type === "array" && !required.has(name)) {
      const minItems = boundedMinItems(prop);
      out[name] = Array.from({ length: minItems }, () => sampleSchemaValue(prop.items, depth + 1));
    } else if (isPlainObject(prop) && prop.type === "array") {
      out[name] = [sampleSchemaValue(prop.items, depth + 1)];
    } else {
      out[name] = sampleSchemaValue(prop, depth + 1);
    }
  }
  return out;
}

function buildContractInstanceSkeleton(schema: Record<string, unknown>): string {
  let skeleton = "{}";
  try {
    if (isPlainObject(schema)) {
      const raw = JSON.stringify(sampleObjectValue(schema, 0, true));
      if (typeof raw === "string" && raw) skeleton = raw;
    }
  } catch {
    skeleton = "{}";
  }
  if (skeleton.length > 1600) skeleton = `${skeleton.slice(0, 1600)}…`;
  return redactText(skeleton).replace(/```/g, "\\u0060\\u0060\\u0060");
}

export function buildOutputContractPromptGuidance(schema: Record<string, unknown>): string {
  let serialized = "";
  try { serialized = JSON.stringify(cloneSafe(schema)) ?? "{}"; } catch { serialized = "[unserializable schema]"; }
  const redacted = redactText(serialized).replace(/```/g, "\\u0060\\u0060\\u0060");
  const acceptedSchema = byteLength(serialized) <= MAX_SCHEMA_BYTES;
  const bounded = acceptedSchema || redacted.length <= MAX_GUIDANCE_CHARS ? redacted : `${redacted.slice(0, MAX_GUIDANCE_CHARS)}…`;
  const skeleton = buildContractInstanceSkeleton(schema);
  return [
    "Output contract (required): End your final response with a single fenced ```json code block containing exactly one JSON object that conforms to this JSON Schema; do not include any other content inside the fence:",
    "```json",
    bounded,
    "```",
    "Obey every maxLength and maxItems limit in the schema; shorten or merge content rather than exceed one.",
    `Instance skeleton — return an instance with these exact keys (no extra keys, do not echo the schema); replace placeholder values with actual content:\n${skeleton}`,
  ].join("\n");
}
