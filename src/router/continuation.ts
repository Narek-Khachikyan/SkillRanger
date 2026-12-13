import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { routerAlgorithmVersion } from "./pipeline.ts";

const tokenVersion = "router-continuation/2.0" as const;
const algorithm = "HS256" as const;
const defaultTtlMs = 15 * 60 * 1000, maxTokenBytes = 4096, maxQuestions = 8, maxStringLength = 256;
const processSecret = randomBytes(32);
const HEADER = { alg: algorithm, typ: "SRCT", version: 1 };
const CLAIM_STRING_KEYS = [
  "fingerprintDigest", "registryDigest", "configDigest", "routingDate", "targetAgent",
  "projectIdentity", "signalDigest", "vocabularyDigest", "semanticHintsDigest",
  "promptDigest", "routingDigest", "questionDigest",
] as const;
const ALLOWED_CLAIMS = new Set<string>(["version", "issuedAt", "expiresAt", "strict", "capabilities", "routerAlgorithmVersion", ...CLAIM_STRING_KEYS]);

export type RouterClarificationQuestion = { id: string; text: string; options: Array<{ value: string; label: string }> };
export type ContinuationAnswer = { questionId: string; value: string };
export type ContinuationBinding = {
  fingerprintDigest: string; registryDigest: string; configDigest: string; routingDate: string;
  targetAgent: string; strict: boolean; capabilities: readonly string[];
  promptProjection: unknown; routingProjection: unknown; projectIdentity: string;
  routerAlgorithmVersion: typeof routerAlgorithmVersion; signalDigest: string; vocabularyDigest: string; semanticHintsDigest: string;
};
export type ContinuationTokenClaims = {
  version: typeof tokenVersion; issuedAt: number; expiresAt: number;
  fingerprintDigest: string; registryDigest: string; configDigest: string; routingDate: string;
  targetAgent: string; strict: boolean; capabilities: string[]; projectIdentity: string;
  routerAlgorithmVersion: typeof routerAlgorithmVersion; signalDigest: string; vocabularyDigest: string; semanticHintsDigest: string;
  promptDigest: string; routingDigest: string; questionDigest: string;
};
export type ContinuationTokenOptions = { secret?: Uint8Array | string; now?: number | Date; ttlMs?: number };
export type VerifyContinuationTokenInput = ContinuationTokenOptions & { token: string; binding: ContinuationBinding; questions: readonly RouterClarificationQuestion[] };
export type ValidatedContinuation = { claims: ContinuationTokenClaims; answers: ContinuationAnswer[] };
export type ContinuationErrorCode = "continuation-invalid" | "continuation-expired" | "clarification-answer-invalid";

export class ContinuationTokenError extends Error {
  readonly code: ContinuationErrorCode;
  constructor(code: ContinuationErrorCode, message: string) { super(message); this.name = "ContinuationTokenError"; this.code = code; }
}

const invalid = (msg: string): never => { throw new ContinuationTokenError("continuation-invalid", msg); };
const answerInvalid = (msg: string): never => { throw new ContinuationTokenError("clarification-answer-invalid", msg); };
const asSecret = (secret?: Uint8Array | string) => {
  const v = typeof secret === "string" ? Buffer.from(secret, "utf8") : secret ?? processSecret;
  if (v.byteLength < 32) invalid("Continuation secret must contain at least 32 bytes.");
  return v;
};
const asNow = (now?: number | Date) => {
  const v = now instanceof Date ? now.getTime() : now ?? Date.now();
  if (!Number.isSafeInteger(v) || v < 0) invalid("Continuation timestamp is invalid.");
  return v;
};
const normalizeText = (v: unknown, field: string, limit = maxStringLength) => {
  if (typeof v !== "string") return invalid(`${field} must be a string.`);
  const norm = v.normalize("NFKC").trim();
  if (!norm || norm.length > limit) invalid(`${field} is empty or too long.`);
  return norm;
};
const normalizeId = (v: unknown, field: string) => normalizeText(v, field, 128).toLowerCase();

const canonicalize = (v: unknown, at = "value"): string => {
  if (v === null || typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : invalid(`${at} must contain only finite numbers.`);
  if (Array.isArray(v)) return `[${v.map((x, i) => canonicalize(x, `${at}[${i}]`)).join(",")}]`;
  if (typeof v === "object") {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) invalid(`${at} must contain plain JSON values.`);
    return `{${Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => `${JSON.stringify(k)}:${canonicalize(x, `${at}.${k}`)}`).join(",")}}`;
  }
  return invalid(`${at} must contain only JSON values.`);
};

const b64uEnc = (v: string | Uint8Array) => Buffer.from(v).toString("base64url");
const b64uDec = (v: string): Buffer => {
  if (!/^[A-Za-z0-9_-]+$/.test(v)) invalid("Continuation token encoding is invalid.");
  try { return Buffer.from(v, "base64url"); } catch { return invalid("Continuation token encoding is invalid."); }
};
const mac = (secret: Uint8Array, v: string) => createHmac("sha256", secret).update(v, "utf8").digest("hex");
const digest = (secret: Uint8Array, v: unknown) => `hmac-sha256:${mac(secret, canonicalize(v))}`;
const safeEqual = (a: string, b: string) => { const ab = Buffer.from(a, "utf8"), bb = Buffer.from(b, "utf8"); return ab.length === bb.length && timingSafeEqual(ab, bb); };

const normalizedCapabilities = (caps: readonly string[]) => {
  if (!Array.isArray(caps) || caps.length > 64) invalid("Capabilities are invalid.");
  const values = caps.map((v, i) => normalizeId(v, `capabilities[${i}]`));
  if (new Set(values).size !== values.length) invalid("Capabilities must be unique.");
  return values.sort((a, b) => a.localeCompare(b));
};

const normalizedQuestions = (questions: readonly RouterClarificationQuestion[]) => {
  if (!Array.isArray(questions) || !questions.length || questions.length > maxQuestions) invalid(`Questions must contain between 1 and ${maxQuestions} items.`);
  const seenIds = new Set<string>();
  return questions.map((q, qi) => {
    if (!q || typeof q !== "object") invalid(`questions[${qi}] is invalid.`);
    const id = normalizeId(q.id, `questions[${qi}].id`);
    if (seenIds.has(id)) invalid("Question IDs must be unique.");
    seenIds.add(id);
    const text = normalizeText(q.text, `questions[${qi}].text`);
    if (!Array.isArray(q.options) || !q.options.length || q.options.length > 32) invalid(`questions[${qi}].options are invalid.`);
    const seenVals = new Set<string>();
    const options = q.options.map((opt, oi) => {
      if (!opt || typeof opt !== "object") invalid(`questions[${qi}].options[${oi}] is invalid.`);
      const value = normalizeId(opt.value, `questions[${qi}].options[${oi}].value`);
      if (seenVals.has(value)) invalid("Question option values must be unique.");
      seenVals.add(value);
      return { value, label: normalizeText(opt.label, `questions[${qi}].options[${oi}].label`) };
    });
    return { id, text, options };
  });
};

const claimsFor = (binding: ContinuationBinding, questions: readonly RouterClarificationQuestion[], secret: Uint8Array, issuedAt: number, expiresAt: number): ContinuationTokenClaims => {
  if (!binding || typeof binding !== "object") invalid("Continuation binding is invalid.");
  if (typeof binding.strict !== "boolean") invalid("Continuation strict flag is invalid.");
  if (binding.routerAlgorithmVersion !== routerAlgorithmVersion) invalid("Continuation router algorithm version is invalid.");
  const targetAgent = normalizeId(binding.targetAgent, "targetAgent"), capabilities = normalizedCapabilities(binding.capabilities);
  return {
    version: tokenVersion, issuedAt, expiresAt, targetAgent, strict: binding.strict, capabilities, routerAlgorithmVersion: binding.routerAlgorithmVersion,
    fingerprintDigest: normalizeText(binding.fingerprintDigest, "fingerprintDigest"),
    registryDigest: normalizeText(binding.registryDigest, "registryDigest"),
    configDigest: normalizeText(binding.configDigest, "configDigest"),
    routingDate: normalizeText(binding.routingDate, "routingDate"),
    projectIdentity: normalizeText(binding.projectIdentity, "projectIdentity"),
    signalDigest: normalizeText(binding.signalDigest, "signalDigest"),
    vocabularyDigest: normalizeText(binding.vocabularyDigest, "vocabularyDigest"),
    semanticHintsDigest: normalizeText(binding.semanticHintsDigest, "semanticHintsDigest"),
    promptDigest: digest(secret, binding.promptProjection),
    routingDigest: digest(secret, { targetAgent, strict: binding.strict, capabilities, projection: binding.routingProjection }),
    questionDigest: digest(secret, normalizedQuestions(questions)),
  };
};

const parseClaims = (token: string, secret: Uint8Array): ContinuationTokenClaims => {
  if (typeof token !== "string" || Buffer.byteLength(token, "utf8") > maxTokenBytes) invalid("Continuation token is invalid.");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => !p)) invalid("Continuation token structure is invalid.");
  const [encH, encP, sig] = parts;
  const hBytes = b64uDec(encH), pBytes = b64uDec(encP);
  if (!safeEqual(mac(secret, `${encH}.${encP}`), sig)) invalid("Continuation token signature is invalid.");
  let header: unknown, payload: unknown;
  try { header = JSON.parse(hBytes.toString("utf8")); payload = JSON.parse(pBytes.toString("utf8")); } catch { invalid("Continuation token JSON is invalid."); }
  if (canonicalize(header) !== canonicalize(HEADER)) invalid("Continuation token header is invalid.");
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) invalid("Continuation token claims are invalid.");
  const claims = payload as Record<string, unknown>;
  const unknown = Object.keys(claims).find((k) => !ALLOWED_CLAIMS.has(k));
  if (unknown) invalid(`Continuation token contains unknown claim ${unknown}.`);
  if (
    claims.version !== tokenVersion || claims.routerAlgorithmVersion !== routerAlgorithmVersion || typeof claims.strict !== "boolean" ||
    !Number.isSafeInteger(claims.issuedAt) || !Number.isSafeInteger(claims.expiresAt) || (claims.expiresAt as number) <= (claims.issuedAt as number) ||
    !Array.isArray(claims.capabilities) || !claims.capabilities.every((v) => typeof v === "string") || CLAIM_STRING_KEYS.some((k) => typeof claims[k] !== "string")
  ) invalid("Continuation token claims have invalid types.");
  return claims as unknown as ContinuationTokenClaims;
};

export const createContinuationToken = (binding: ContinuationBinding, questions: readonly RouterClarificationQuestion[], options: ContinuationTokenOptions = {}) => {
  const secret = asSecret(options.secret), issuedAt = asNow(options.now), ttlMs = options.ttlMs ?? defaultTtlMs;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > defaultTtlMs) invalid("Continuation token TTL must be between 1 ms and 15 minutes.");
  const expiresAt = issuedAt + ttlMs;
  if (!Number.isSafeInteger(expiresAt)) invalid("Continuation token expiration is invalid.");
  const encH = b64uEnc(JSON.stringify(HEADER)), encP = b64uEnc(canonicalize(claimsFor(binding, questions, secret, issuedAt, expiresAt)));
  const token = `${encH}.${encP}.${mac(secret, `${encH}.${encP}`)}`;
  if (Buffer.byteLength(token, "utf8") > maxTokenBytes) invalid("Continuation token exceeds the maximum size.");
  return { token, expiresAt: new Date(expiresAt).toISOString() };
};

export const verifyContinuationToken = ({ token, binding, questions, secret: rawSecret, now }: VerifyContinuationTokenInput): ContinuationTokenClaims => {
  const secret = asSecret(rawSecret), claims = parseClaims(token, secret), currentTime = asNow(now);
  if (currentTime >= claims.expiresAt) throw new ContinuationTokenError("continuation-expired", "Continuation token has expired.");
  if (currentTime < claims.issuedAt) invalid("Continuation token is not valid yet.");
  if (canonicalize(claims) !== canonicalize(claimsFor(binding, questions, secret, claims.issuedAt, claims.expiresAt))) invalid("Continuation token binding does not match the current request.");
  return claims;
};

export const validateClarificationAnswers = (questions: readonly RouterClarificationQuestion[], answers: readonly ContinuationAnswer[]): ContinuationAnswer[] => {
  const normalized = normalizedQuestions(questions);
  if (!Array.isArray(answers) || answers.length !== normalized.length) answerInvalid("Exactly one answer is required for every clarification question.");
  const byId = new Map(normalized.map((q) => [q.id, q])), seen = new Set<string>();
  return answers.map((answer, i) => {
    if (!answer || typeof answer !== "object") answerInvalid(`answers[${i}] is invalid.`);
    const questionId = normalizeId(answer.questionId, `answers[${i}].questionId`), value = normalizeId(answer.value, `answers[${i}].value`);
    if (seen.has(questionId)) answerInvalid(`answers[${i}] duplicates a question.`);
    seen.add(questionId);
    const q = byId.get(questionId) ?? answerInvalid(`answers[${i}] references an unknown question.`);
    if (!q.options.some((o) => o.value === value)) answerInvalid(`answers[${i}] contains an unsupported option.`);
    return { questionId, value };
  }).sort((a, b) => a.questionId.localeCompare(b.questionId));
};

export const validateContinuation = ({ answers, ...input }: VerifyContinuationTokenInput & { answers: readonly ContinuationAnswer[] }): ValidatedContinuation => ({
  claims: verifyContinuationToken(input), answers: validateClarificationAnswers(input.questions, answers),
});

export const continuationTokenTtlMs = defaultTtlMs;
