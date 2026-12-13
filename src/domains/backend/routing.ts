import { defaultDomainsRoot } from "../../paths.ts";
import type { ProjectFingerprint, Recommendation, RegistrySkill, SkillLane } from "../../types.ts";
import { loadBundledDomainManifestSync, registerDomainPack } from "../registry.ts";
import type { DomainRoutingPolicy } from "../types.ts";
import { hasAnyToken, tokenize } from "../routing-helpers.ts";
import { backendValidatorEvaluators } from "./validators.ts";

const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

const backendTokens = words(
  "api endpoint endpoints route handler route-handler server-action server service backend prisma @prisma/client drizzle drizzle-orm next-auth @auth/core auth authentication authorization persistence database db postgres postgresql query migration migrations schema model nodejs node express nestjs cache апи эндпоинт роут хэндлер хендлер серверный экшен бэкенд призма дриззл аутентификация аутентификацию аутентификации аутентификацией авторизация авторизацию авторизации авторизацией персистентность база базы базу базой бд данных миграция миграции миграцию миграцией миграций схема схемы схему схемой сервис служба сессия сессию сессии сессией токен jwt",
);
const frontendOnlyTokens = words(
  "accessibility browser component css e2e frontend hydration landing mobile page playwright react responsive rsc screenshot tailwind visual visually интерфейс страница фронтенд сайт сайта лендинг красивый красивым стильный современный визуальный премиальный дорогой адаптивный дизайн редизайн ребрендинг",
);
const frontendOnlyPhrases = [
  "красивый дизайн", "красивым дизайном", "стильный дизайн", "современный дизайн", "визуальный дизайн",
  "премиальный вид", "дорогой вид", "сделай красиво", "landing page", "лендинг", "красивый сайт",
  "tailor tailwind", "tailwind css", "visual design", "beautiful design", "polished design",
  "modern visual style", "responsive design", "адаптивный дизайн",
];
const genericNonDomainTokens = words(
  "changelog cli covering csv date dependency docs documentation export formatting helper index license package pure python rate readme release reports rust script swift terraform terminal",
);
const hardNonBackendTokens = words("native swift cli");
const requiredStackTags = words("prisma drizzle next-auth nodejs express nestjs postgresql");
const syntheticMarkers = ["synthetic", "cyclic", "conflicting", "oversized", "contractless", "input-required"];
const rscDeferPhrases = ["pending", "cached route", "stale", "rsc", "hydration", "client component"];

const specializedIntentHints: Record<string, string[]> = {
  "backend.api-design": ["api", "openapi", "open api", "endpoint", "route handler", "server action", "json schema", "rest", "contract", "апи", "эндпоинт", "роут", "контракт", "спека"],
  "backend.persistence": ["prisma", "drizzle", "database", "migration", "schema", "data model", "призма", "дриззл", "база данных", "базы данных", "базу данных", "модель данных", "модели данных", "схема базы", "схемы базы", "схему базы", "миграция", "миграцию", "миграции", "миграцией"],
  "backend.auth": ["auth", "authentication", "authorization", "next-auth", "next auth", "session", "jwt", "аутентификация", "аутентификацию", "авторизация", "авторизацию", "сессия", "сессию", "сессии"],
};
const allSpecializedHints = Object.values(specializedIntentHints).flat();

const hasSpecializedIntent = (intent?: string) => {
  if (!intent) return false;
  const norm = intent.toLowerCase();
  const tokens = tokenize(intent);
  return allSpecializedHints.some((h) => (h.includes(" ") ? norm.includes(h) : tokens.has(h)));
};

const specializedIntentScore = (skillId: string, intent?: string) => {
  if (!intent) return 0;
  const hints = specializedIntentHints[skillId] ?? [];
  if (hints.length === 0) return 0;
  const norm = intent.toLowerCase();
  const tokens = tokenize(intent);
  let score = 0;
  for (const h of hints) {
    if (h.includes(" ")) { if (norm.includes(h)) score += 1.5; }
    else if (tokens.has(h)) score += 0.65;
  }
  return Math.max(0, Math.min(1, score / 1.5));
};

const hasRequiredStackTags = (fp: ProjectFingerprint, skill: RegistrySkill) => {
  const tags = new Set(fp.tags);
  return skill.manifest.stackTags.filter((t) => requiredStackTags.has(t)).every((t) => tags.has(t));
};

const routing: DomainRoutingPolicy = {
  rejectIntent(intent) {
    if (!intent) return false;
    const norm = intent.toLowerCase();
    if (syntheticMarkers.some((m) => norm.includes(m))) return true;
    const tokens = tokenize(intent);
    if (frontendOnlyPhrases.some((p) => norm.includes(p)) && !hasAnyToken(tokens, backendTokens)) return true;
    if (norm.includes("server action") && norm.includes("review") && rscDeferPhrases.some((p) => norm.includes(p))) return true;
    if (hasAnyToken(tokens, hardNonBackendTokens)) return true;
    return (hasAnyToken(tokens, frontendOnlyTokens) || hasAnyToken(tokens, genericNonDomainTokens)) && !hasAnyToken(tokens, backendTokens);
  },
  laneAdjustment(lane: SkillLane, intent?: string) {
    if (!intent || !hasSpecializedIntent(intent)) return 0;
    return lane === "implementation" ? 0.08 : lane === "design" ? -0.08 : 0;
  },
  skillAdjustment(skill, intent) {
    if (!intent) return 0;
    const score = specializedIntentScore(skill.manifest.id, intent);
    if (score >= 0.5) return 0.35;
    if (!hasSpecializedIntent(intent)) return 0;
    return score > 0 ? 0.18 * score : -0.14;
  },
  includeSkill: (fp, skill) => hasRequiredStackTags(fp, skill),
  compose(recommendations: Recommendation[]) {
    const primary = recommendations[0];
    if (!primary) return recommendations;
    const companions = [...recommendations].sort((a, b) => b.score - a.score).slice(1, 3).map((r) => ({ ...r, role: "companion" as const }));
    return [{ ...primary, role: "primary" as const }, ...companions];
  },
};

export const backendDomainManifest = loadBundledDomainManifestSync({
  domainId: "backend",
  manifestUrl: new URL("../../../domains/backend/domain.manifest.json", import.meta.url),
});

export const registerBackendDomainPack = () =>
  registerDomainPack({
    manifest: backendDomainManifest,
    routing,
    root: `${defaultDomainsRoot}/backend`,
    validators: ["backend/contract-test", "backend/migration-safety", "backend/secret-audit"],
    validatorEvaluators: backendValidatorEvaluators,
  });
