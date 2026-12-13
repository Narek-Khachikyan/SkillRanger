import { phaseRankForSkill } from "./phases.ts";
import { defaultDomainsRoot } from "../../paths.ts";
import type { ProjectFingerprint, Recommendation, RegistrySkill, SkillLane } from "../../types.ts";
import { loadBundledDomainManifestSync, registerDomainPack } from "../registry.ts";
import type { DomainRoutingPolicy } from "../types.ts";
import { analyzeFrontendIntent, type CanonicalFrontendIntent } from "./intents/index.ts";
import { evaluateFrontendRunPolicy } from "./run-policy.ts";
import { frontendValidatorEvaluators } from "./validators.ts";
import { hasAnyToken, tokenize } from "../routing-helpers.ts";

const nonDomainOnlyTokens = new Set(["api", "архитектура", "база", "бэкенд", "backend", "cache", "данных", "database", "db", "endpoint", "migration", "node", "postgresql", "query", "server", "service", "сервис", "схема"]);
const nonDomainPhrases = ["api design", "data model", "database design", "database schema", "design the database", "дизайн базы данных", "дизайн схемы базы", "схема базы данных"];
const nonDomainTokens = new Set(["changelog", "cli", "covering", "csv", "date", "dependency", "docs", "documentation", "export", "formatting", "helper", "index", "license", "migration", "package", "pure", "python", "rate", "readme", "release", "reports", "rust", "script", "sql", "swift", "terraform", "terminal"]);
const hardNonDomainTokens = new Set(["native", "swift"]);
const domainTokens = new Set(["accessibility", "browser", "component", "css", "e2e", "frontend", "hydration", "landing", "mobile", "next", "next.js", "nextjs", "page", "playwright", "react", "responsive", "rsc", "screenshot", "tailwind", "test", "testing", "ui", "visual", "visually", "интерфейс", "страница", "фронтенд"]);
const motionAuditVerbTokens = new Set(["audit", "review", "аудит", "проверить", "проверь", "проверьте", "проверка", "ревью"]);
const motionSubjectTokens = new Set(["animation", "animations", "motion", "анимация", "анимации", "анимаций", "анимацию", "моушн"]);
const designIntentPhrases = ["make this app better", "make this page better", "make the page better"];
const implementationDesignPhrases = ["component api", "controlled and uncontrolled", "data model", "render props", "state ownership"];
const designIntentTokens = new Set(["design", "distinctive", "landing", "mobile", "palette", "polish", "polished", "rebrand", "redesign", "refresh", "revamp", "modernize", "responsive", "spacing", "typography", "ui", "visual", "visually", "дизайн", "редизайн", "ребрендинг", "современный"]);
const intentGatedSkillIds = new Set(["frontend.motion-audit", "frontend.motion-design", "frontend.visual-critic"]);
const visualCriticActionTokens = new Set(["compare", "critique", "evaluate", "rank", "review", "select", "reject", "сравни", "сравните", "оцени", "оцените", "выбери", "выберите", "проверь", "проверьте"]);
const visualCriticEvidencePhrases = ["rendered variant", "rendered variants", "variant screenshot", "variant screenshots", "these two screenshots", "two screenshots", "mobile and desktop screenshots", "два скриншота", "отрисованного варианта", "отрисованных варианта", "скриншот варианта", "скриншоты вариантов", "эти два скриншота", "мобильным и десктопным скриншотам"];
const requiredStackTags = new Set(["nextjs", "vite", "react", "tailwind", "playwright"]);
const materialBuildActionTokens = new Set(["create", "build", "implement", "design", "создай", "создать", "сделай", "разработай", "реализуй", "дай"]);
const interfaceArtifactTokens = new Set(["site", "website", "page", "landing", "interface", "frontend", "ui", "сайт", "сайта", "страница", "страницу", "лендинг", "интерфейс", "фронтенд"]);
const agentsMdPhrases = ["agents.md", "agent instructions", "agent context", "coding agent guidance", "инструкции для агента", "инструкции для ии-агента", "контекст агента"];
const designCanonicalIntents = new Set<CanonicalFrontendIntent>(["design-system", "design-to-code", "interaction-polish", "motion-design", "tailwind-ui-polish", "ux-critique", "visual-design-polish"]);
const canonicalIntentPriority: CanonicalFrontendIntent[] = ["motion-audit", "audit", "accessibility-review", "design-to-code", "design-system", "performance-review", "interaction-polish", "motion-design", "visual-design-polish", "tailwind-ui-polish", "ux-critique"];
const canonicalIntentSet = new Set<string>(canonicalIntentPriority);

const canonicalIntentForSkill = (skillId: string): CanonicalFrontendIntent | undefined => {
  const name = skillId.startsWith("frontend.") ? skillId.slice("frontend.".length) : "";
  return canonicalIntentSet.has(name) ? (name as CanonicalFrontendIntent) : undefined;
};

const legacySpecializedIntentHints: Record<string, string[]> = {
  "frontend.agents-md-bootstrap": ["accessibility checks", "agent instructions", "agents.md", "bootstrap", "browser qa", "build/test commands", "design conventions", "documenting"],
  "frontend.next-app-router-review": ["app router", "cache", "cached route data", "next", "next.js", "pending/error ui", "route data", "route handler", "rsc", "server action", "server actions", "use client"],
  "frontend.playwright-debug": ["actionability", "browser test", "chromium", "ci", "e2e", "flake", "flaky", "locator", "playwright", "spec fails", "test-results", "timeout", "trace"],
  "frontend.react-component-design": ["boolean prop", "component api", "composition", "controlled", "derived during render", "prop sprawl", "react value", "uncontrolled"],
  "frontend.react-app-review": ["data flow", "derived during render", "effect", "provider", "state ownership", "state reset", "state resets", "useeffect"],
  "frontend.testing-strategy": ["component test", "e2e mix", "frontend testing strategy", "no tests", "playwright component", "test portfolio", "tests are bad", "testing strategy", "unit"],
  "frontend.visual-critic": ["compare rendered variants", "compare screenshots", "compare these two rendered variants", "rendered variants", "these two screenshots", "two rendered variants", "two screenshots", "variant screenshots", "сравни два отрисованных варианта", "сравни скриншоты вариантов", "сравните два отрисованных варианта", "сравните скриншоты вариантов", "два скриншота", "отрисованных варианта", "скриншоты вариантов", "эти два скриншота"],
};

const companionSkillIds: Record<string, string[]> = {
  "frontend.visual-design-polish": ["frontend.motion-design", "frontend.accessibility-review", "frontend.tailwind-ui-polish", "frontend.interaction-polish"],
  "frontend.design-to-code": ["frontend.motion-design", "frontend.tailwind-ui-polish", "frontend.interaction-polish", "frontend.accessibility-review"],
  "frontend.design-system": ["frontend.tailwind-ui-polish", "frontend.accessibility-review"],
  "frontend.tailwind-ui-polish": ["frontend.accessibility-review"],
  "frontend.interaction-polish": ["frontend.accessibility-review"],
  "frontend.ux-critique": ["frontend.accessibility-review"],
};

const isMotionAuditIntent = (intent?: string) => Boolean(intent && hasAnyToken(tokenize(intent), motionAuditVerbTokens) && hasAnyToken(tokenize(intent), motionSubjectTokens));
const isVisualCriticIntent = (intent?: string) => Boolean(intent && hasAnyToken(tokenize(intent), visualCriticActionTokens) && visualCriticEvidencePhrases.some((p) => intent.toLowerCase().includes(p)));
const isAgentsMdIntent = (intent?: string) => Boolean(intent && agentsMdPhrases.some((p) => intent.toLowerCase().includes(p)));

const legacySpecializedIntentScore = (skillId: string, intent: string) => {
  const hints = legacySpecializedIntentHints[skillId] ?? [];
  if (hints.length === 0) return 0;
  const normalized = intent.toLowerCase(), tokens = tokenize(intent);
  let score = 0;
  for (const h of hints) {
    if (h.includes(" ")) { if (normalized.includes(h)) score += h.split(" ").length >= 2 ? 1.5 : 1; }
    else if (tokens.has(h)) score += 0.65;
  }
  return Math.max(0, Math.min(1, score / 1.5));
};

const specializedIntentScore = (skill: RegistrySkill, intent?: string) => {
  if (!intent) return 0;
  const expected = canonicalIntentForSkill(skill.manifest.id);
  return expected ? (analyzeFrontendIntent(intent).intents.has(expected) ? 1 : 0) : legacySpecializedIntentScore(skill.manifest.id, intent);
};

const primaryCanonicalIntent = (intent: string): CanonicalFrontendIntent | undefined => {
  const { intents, normalized } = analyzeFrontendIntent(intent);
  if (Object.keys(legacySpecializedIntentHints).some((id) => legacySpecializedIntentScore(id, intent) >= 0.5)) return undefined;
  const tokens = tokenize(intent);
  if (intents.has("audit") && /\b(preflight|audit|quality gate|release-readiness|ship readiness|scorecard)\b/u.test(normalized)) return "audit";
  if (intents.has("visual-design-polish") && intents.has("motion-design") && hasAnyToken(tokens, materialBuildActionTokens) && hasAnyToken(tokens, interfaceArtifactTokens)) return "visual-design-polish";
  if (intents.has("interaction-polish") && /\b(interaction polish|polish this modal|drag|drop|drawer|toast|взаимодействие|дровер|тост)\b/u.test(normalized)) return "interaction-polish";
  if (intents.has("ux-critique") && /\b(critique|usability|onboarding|cognitive|wayfinding|user flow|information architecture|ux|юзабилити|онбординг|сценарий|путь пользователя)\b/u.test(normalized)) return "ux-critique";
  if (intents.has("tailwind-ui-polish") && !["audit", "accessibility-review", "design-system", "design-to-code"].some((c) => intents.has(c as CanonicalFrontendIntent)) && /\btailwind\b/u.test(normalized)) return "tailwind-ui-polish";
  if (intents.has("tailwind-ui-polish") && intents.has("accessibility-review") && !/\b(accessibility|aria|contrast|focus|focus-visible|keyboard|wcag|доступность|клавиатура|фокус|контраст)\b/u.test(normalized)) return "tailwind-ui-polish";
  return canonicalIntentPriority.find((c) => intents.has(c));
};

const hasSpecializedIntent = (intent?: string) => {
  if (!intent) return false;
  if (analyzeFrontendIntent(intent).intents.size > 0 || isMotionAuditIntent(intent)) return true;
  const normalized = intent.toLowerCase(), tokens = tokenize(intent);
  return Object.values(legacySpecializedIntentHints).flat().some((h) => h.includes(" ") ? normalized.includes(h) : tokens.has(h));
};

const isAuditIntent = (intent?: string) => Boolean(intent && primaryCanonicalIntent(intent) === "audit");

const routing: DomainRoutingPolicy = {
  rejectIntent(intent) {
    if (!intent) return false;
    if (nonDomainPhrases.some((p) => intent.toLowerCase().includes(p))) return true;
    const tokens = tokenize(intent);
    if (hasAnyToken(tokens, hardNonDomainTokens)) return true;
    return (hasAnyToken(tokens, nonDomainOnlyTokens) || hasAnyToken(tokens, nonDomainTokens)) && !hasAnyToken(tokens, domainTokens);
  },
  laneAdjustment(lane: SkillLane, intent?: string) {
    if (!intent) return lane === "framework" ? 0.02 : 0;
    const normalized = intent.toLowerCase();
    if (lane === "agent-context" && normalized.includes("agents.md")) return 0.08;
    if (implementationDesignPhrases.some((p) => normalized.includes(p))) return lane === "design" ? -0.08 : 0;
    const canonical = primaryCanonicalIntent(intent);
    const hasDesignIntent = (canonical !== undefined && designCanonicalIntents.has(canonical)) || hasAnyToken(tokenize(intent), designIntentTokens) || designIntentPhrases.some((p) => normalized.includes(p));
    return !hasDesignIntent ? 0 : (lane === "design" ? 0.08 : -0.08);
  },
  skillAdjustment(skill, intent) {
    const id = skill.manifest.id, score = specializedIntentScore(skill, intent);
    if (intentGatedSkillIds.has(id) && (!intent || score === 0)) return -0.01;
    if (!intent) return 0;
    if (id === "frontend.audit") return isAuditIntent(intent) ? 0.35 : 0;
    if (id === "frontend.visual-critic") return isVisualCriticIntent(intent) ? 0.35 : 0;
    if (id === "frontend.playwright-debug") return legacySpecializedIntentScore(id, intent) >= 0.5 ? 0.35 : -0.18;
    if (legacySpecializedIntentScore(id, intent) >= 0.5) return 0.35;
    if (!hasSpecializedIntent(intent)) return 0;
    const expected = canonicalIntentForSkill(id), primary = primaryCanonicalIntent(intent);
    if (expected && expected === primary) return 0.25 * (score || 1);
    if (expected && !analyzeFrontendIntent(intent).intents.has(expected) && primary !== expected) return -0.14;
    return score > 0 ? 0.18 * score : -0.14;
  },
  includeSkill(fingerprint, skill, intent) {
    const id = skill.manifest.id, tags = new Set(fingerprint.tags);
    if (!skill.manifest.stackTags.filter((t) => requiredStackTags.has(t)).every((t) => tags.has(t))) return false;
    if (id === "frontend.agents-md-bootstrap" && (fingerprint.agentContext?.agentsMd?.present || (intent !== undefined && !isAgentsMdIntent(intent)))) return false;
    if (id === "frontend.audit" && !isAuditIntent(intent)) return false;
    if (id === "frontend.visual-critic" && !isVisualCriticIntent(intent)) return false;
    if (intentGatedSkillIds.has(id) && specializedIntentScore(skill, intent) === 0 && !(id === "frontend.motion-audit" && isMotionAuditIntent(intent))) return false;
    return true;
  },
  compose(recommendations: Recommendation[]) {
    const primary = recommendations[0];
    if (!primary) return recommendations;
    const companions = (companionSkillIds[primary.skillId] ?? [])
      .flatMap((id) => { const r = recommendations.find((c) => c.skillId === id); return r ? [{ ...r, role: "companion" as const }] : []; })
      .sort((a, b) => b.score - a.score || phaseRankForSkill(a.skillId) - phaseRankForSkill(b.skillId))
      .slice(0, 2);
    return [{ ...primary, role: "primary" as const }, ...companions];
  },
};

export const frontendDomainManifest = loadBundledDomainManifestSync({
  domainId: "frontend",
  manifestUrl: new URL("../../../domains/frontend/domain.manifest.json", import.meta.url),
});

export const registerFrontendDomainPack = () =>
  registerDomainPack({
    manifest: frontendDomainManifest,
    routing,
    runPolicy: { evaluate: evaluateFrontendRunPolicy },
    root: `${defaultDomainsRoot}/frontend`,
    validators: ["frontend/browser-hard-gates", "frontend/tailwind-source", "frontend/performance-claims", "frontend/identity-diversification"],
    validatorEvaluators: frontendValidatorEvaluators,
  });
