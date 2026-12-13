import { isDeepStrictEqual } from "node:util";

const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const resolveRef = (root: Record<string, unknown>, ref: string): unknown =>
  ref.startsWith("#/") ? ref.slice(2).split("/").reduce<unknown>((cur, seg) => record(cur) ? cur[seg.replaceAll("~1", "/").replaceAll("~0", "~")] : undefined, root) : undefined;
const formatOk = (fmt: unknown, v: string) =>
  fmt === "date" ? /^\d{4}-\d{2}-\d{2}$/.test(v) : fmt === "date-time" ? /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v) : true;

export const validateJsonSchema = (schema: unknown, value: unknown, at = "$", rootSchema: unknown = schema): string[] => {
  if (!record(schema)) return [`${at}: schema must be an object.`];
  const root = record(rootSchema) ? rootSchema : schema;
  if (typeof schema.$ref === "string") {
    const ref = resolveRef(root, schema.$ref);
    return ref === undefined ? [`${at}: unresolved schema reference ${schema.$ref}.`] : validateJsonSchema(ref, value, at, root);
  }
  const errors: string[] = [];
  if (Array.isArray(schema.enum) && !schema.enum.some((c) => isDeepStrictEqual(c, value))) errors.push(`${at}: value is not in enum.`);
  if (Object.hasOwn(schema, "const") && !isDeepStrictEqual(schema.const, value)) errors.push(`${at}: value does not match const.`);
  if (Array.isArray(schema.oneOf) && schema.oneOf.filter((c) => validateJsonSchema(c, value, at, root).length === 0).length !== 1) errors.push(`${at}: value must match exactly one schema.`);
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((c) => validateJsonSchema(c, value, at, root).length === 0)) errors.push(`${at}: value does not match any allowed schema.`);
  if (Array.isArray(schema.allOf)) schema.allOf.forEach((c) => errors.push(...validateJsonSchema(c, value, at, root)));
  if (record(schema.not) && validateJsonSchema(schema.not, value, at, root).length === 0) errors.push(`${at}: value matches a forbidden schema.`);

  const type = schema.type ?? (schema.properties !== undefined || schema.required !== undefined || schema.additionalProperties !== undefined ? "object" : undefined);
  switch (type) {
    case "object": {
      if (!record(value)) { errors.push(`${at}: expected object.`); break; }
      const props = record(schema.properties) ? schema.properties : {}, keyCount = Object.keys(value).length;
      if (typeof schema.minProperties === "number" && keyCount < schema.minProperties) errors.push(`${at}: requires at least ${schema.minProperties} properties.`);
      if (typeof schema.maxProperties === "number" && keyCount > schema.maxProperties) errors.push(`${at}: allows at most ${schema.maxProperties} properties.`);
      if (Array.isArray(schema.required)) for (const k of schema.required) if (typeof k === "string" && (!Object.hasOwn(value, k) || value[k] === undefined)) errors.push(`${at}.${k}: required property is missing.`);
      if (schema.additionalProperties === false) {
        for (const k of Object.keys(value)) if (!Object.hasOwn(props, k)) errors.push(`${at}.${k}: additional property is not allowed.`);
      } else if (record(schema.additionalProperties)) {
        for (const k of Object.keys(value)) if (!Object.hasOwn(props, k)) errors.push(...validateJsonSchema(schema.additionalProperties, value[k], `${at}.${k}`, root));
      }
      for (const [k, child] of Object.entries(props)) if (Object.hasOwn(value, k)) errors.push(...validateJsonSchema(child, value[k], `${at}.${k}`, root));
      break;
    }
    case "array":
      if (!Array.isArray(value)) errors.push(`${at}: expected array.`);
      else {
        if (typeof schema.minItems === "number" && value.length < schema.minItems) errors.push(`${at}: requires at least ${schema.minItems} items.`);
        if (typeof schema.maxItems === "number" && value.length > schema.maxItems) errors.push(`${at}: allows at most ${schema.maxItems} items.`);
        if (schema.uniqueItems === true && value.some((item, i) => value.findIndex((c) => isDeepStrictEqual(c, item)) !== i)) errors.push(`${at}: items must be unique.`);
        if (schema.items !== undefined) value.forEach((item, i) => errors.push(...validateJsonSchema(schema.items, item, `${at}[${i}]`, root)));
      }
      break;
    case "string":
      if (typeof value !== "string") errors.push(`${at}: expected string.`);
      else {
        if (typeof schema.minLength === "number" && value.length < schema.minLength) errors.push(`${at}: string is too short.`);
        if (typeof schema.maxLength === "number" && value.length > schema.maxLength) errors.push(`${at}: string is too long.`);
        if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) errors.push(`${at}: string does not match its pattern.`);
        if (schema.format !== undefined && !formatOk(schema.format, value)) errors.push(`${at}: string does not match format ${String(schema.format)}.`);
      }
      break;
    case "number":
    case "integer":
      if (!(type === "integer" ? Number.isInteger(value) : typeof value === "number" && Number.isFinite(value))) errors.push(`${at}: expected ${type}.`);
      else {
        if (typeof schema.minimum === "number" && (value as number) < schema.minimum) errors.push(`${at}: ${type} is below minimum.`);
        if (typeof schema.maximum === "number" && (value as number) > schema.maximum) errors.push(`${at}: ${type} is above maximum.`);
      }
      break;
    case "boolean": if (typeof value !== "boolean") errors.push(`${at}: expected boolean.`); break;
    case undefined: break;
    default: errors.push(`${at}: unsupported schema type ${String(type)}.`);
  }
  return errors;
};
