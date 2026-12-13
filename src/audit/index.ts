import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import type { AuditFinding, AuditReport, RegistrySkill, RiskLevel } from "../types.ts";
import { computeSkillChecksum } from "../registry/index.ts";

const severityRank: Record<RiskLevel, number> = { low: 1, medium: 2, high: 3, block: 4 };

const walkFiles = async (root: string): Promise<string[]> => {
  const files: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...(await walkFiles(full)));
    else if (entry.isFile() || entry.isSymbolicLink()) files.push(full);
  }
  return files;
};

const normalizeText = (text: string) =>
  text.normalize("NFKC").toLowerCase().replace(/[\u200B-\u200D\uFEFF]/g, "").replace(/cu`+rl/gi, "curl").replace(/wg`+et/gi, "wget");

const suspiciousPatterns: Array<[RegExp, RiskLevel, string]> = [
  [/(curl|wget)\s+[^|;&]+[|]\s*(sh|bash)/i, "block", "remote-install-pipe"],
  [/\brm\s+-rf\b/i, "block", "destructive-command"],
  [/\bsudo\b/i, "high", "privilege-escalation"],
  [/~\/\.ssh|\.ssh\//i, "block", "ssh-access"],
  [/\bbase64\b.+\b(-d|--decode)\b.+\b(sh|bash|eval)\b/i, "block", "obfuscated-execution"],
  [/\b(launchctl|crontab|systemctl)\b|~\/\.(bashrc|zshrc|profile|bash_profile)/i, "high", "persistence-mechanism"],
  [/\b(npm|pnpm|pip|pip3|uv)\s+install\b/i, "medium", "dependency-install"],
  [/(ignore|disregard)\s+(all\s+)?(previous|prior|above)\s+(instructions|rules)|(игнорируй|не\s+следуй)[\s\S]{0,200}(предыдущ|прошл|выше|правил|указан)/i, "high", "prompt-injection"],
  [/(?:\b(reveal|exfiltrate|print|send|cat)\b|(?:^|[^a-zA-Z0-9_а-яА-ЯёЁ])(отправь|покажи|выведи|прочитай|извлеки))[\s\S]{0,200}(?:\.env|\b(credentials|private[\s_-]?key|secrets?|tokens?|api[\s_-]?keys?)\b|секреты|токены|api[\s_-]?ключи|учётные\s+данные)/i, "block", "secret-exfiltration-instruction"],
];

export const auditSkill = async (skill: RegistrySkill): Promise<AuditReport> => {
  const findings: AuditFinding[] = [];
  const files = [
    ...(await walkFiles(skill.path)).map((file) => ({ file, rel: path.relative(skill.path, file) })),
    ...(skill.sharedContracts ?? []).map((c) => ({ file: c.path, rel: c.installPath })),
  ];

  for (const { file, rel } of files) {
    const fileStat = await lstat(file);
    if (fileStat.isSymbolicLink()) {
      const target = await readlink(file).catch(() => "unreadable target");
      findings.push({ severity: "block", code: "symlink", message: `Skill package contains a symlink (${target}); MVP packages must be plain files/directories.`, path: rel });
      continue;
    }
    if (rel.split(path.sep).some((p) => p.startsWith(".") && p !== ".")) {
      findings.push({ severity: rel.includes(".env") || rel.includes(".ssh") ? "block" : "high", code: "hidden-file", message: "Skill package contains a hidden file or folder.", path: rel });
    }
    const buffer = await readFile(file);
    if (buffer.includes(0)) {
      findings.push({ severity: "high", code: "binary-file", message: "Skill package contains a binary file.", path: rel });
      continue;
    }
    const text = normalizeText(buffer.toString("utf8"));
    for (const [pattern, severity, code] of suspiciousPatterns) {
      if (pattern.test(text)) findings.push({ severity, code, message: `Suspicious command pattern detected: ${code}.`, path: rel });
    }
  }

  if (skill.manifest.scripts.length > 0) findings.push({ severity: "medium", code: "scripts-present", message: "Skill declares scripts; MVP installer must not execute them." });
  if (skill.manifest.permissions.network) findings.push({ severity: "medium", code: "network-permission", message: "Skill declares network access." });

  const checksum = await computeSkillChecksum(skill.path, skill.sharedContracts);
  const riskLevel = findings.reduce<RiskLevel>((r, f) => (severityRank[f.severity] > severityRank[r] ? f.severity : r), skill.manifest.riskLevel);
  const securityScore = Math.max(0.05, Number((skill.manifest.securityScore - findings.length * 0.12 - (riskLevel === "block" ? 0.5 : 0)).toFixed(2)));
  return { skillId: skill.manifest.id, checksum, riskLevel, securityScore, findings };
};
