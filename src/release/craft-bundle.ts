import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { packageRoot } from "../paths.ts";
import { loadCraftCatalog } from "../domains/frontend/design/craft.ts";

export const defaultCraftRoot = path.join(packageRoot, "domains", "frontend", "craft");
export const defaultSkillPackageRoot = path.join(packageRoot, "registry", "skills", "frontend.visual-design-polish");
export const bundledCraftDirectory = (skillPackageRoot: string) => path.join(skillPackageRoot, "references", "craft");

export type CraftBundleSource = { name: string; sourcePath: string };

export const craftBundleSources = async (craftRoot: string): Promise<CraftBundleSource[]> => {
  const { references } = await loadCraftCatalog(craftRoot);
  return [
    { name: "craft-catalog.json", sourcePath: path.join(craftRoot, "craft-catalog.json") },
    ...references.map(({ file }) => ({ name: file, sourcePath: path.join(craftRoot, file) })),
  ];
};

export const bundleFrontendCraft = async (
  input: { craftRoot?: string; skillPackageRoot?: string } = {},
): Promise<{ files: string[]; catalogIdentity: { id: string; kinds: string[] } }> => {
  const craftRoot = path.resolve(input.craftRoot ?? defaultCraftRoot);
  const targetRoot = bundledCraftDirectory(path.resolve(input.skillPackageRoot ?? defaultSkillPackageRoot));
  const { catalog } = await loadCraftCatalog(craftRoot);
  const sources = await craftBundleSources(craftRoot);
  const sourceNames = new Set(sources.map(({ name }) => name));

  for (const entry of await readdir(targetRoot).catch(() => [] as string[])) {
    if (!sourceNames.has(entry)) await rm(path.join(targetRoot, entry), { force: true });
  }
  await mkdir(targetRoot, { recursive: true });
  const files: string[] = [];
  for (const { name, sourcePath } of sources) {
    await writeFile(path.join(targetRoot, name), await readFile(sourcePath));
    files.push(`references/craft/${name}`);
  }
  return { files: files.sort(), catalogIdentity: { id: catalog.id, kinds: Object.keys(catalog.categories) } };
};
