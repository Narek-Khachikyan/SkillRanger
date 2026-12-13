import type { ExampleScene } from "./example-types.ts";

const palette = { canvas: "#f5f3ee", surface: "#ffffff", text: "#18201d", muted: "#66716c", border: "#c9d0cc", accent: "#176b55", status: "#a2472f", bad: "#7d2d2d" } as const;
const escapeXml = (v: string) => v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
const fontSize = (e: 1 | 2 | 3) => ({ 1: 16, 2: 22, 3: 34 })[e];

export const renderExamplePlate = (scene: ExampleScene) => {
  const desktop = scene.viewport === "desktop";
  const [width, height, margin, headerH, blockH] = desktop ? [1440, 900, 72, 116, 118] : [390, 844, 24, 104, 104];
  const contentW = width - margin * 2;
  const blocks = scene.blocks.map((b, i) => {
    const y = margin + headerH + i * (blockH + 18);
    const inset = 22 + (3 - b.emphasis) * 8;
    return [
      `<rect x="${margin}" y="${y}" width="${contentW}" height="${blockH}" rx="10" fill="${palette.surface}" stroke="${palette.border}"/>`,
      `<text x="${margin + inset}" y="${y + 42}" fill="${b.kind === "status" ? palette.status : palette.text}" font-family="system-ui, sans-serif" font-size="${fontSize(b.emphasis)}" font-weight="${b.emphasis === 3 ? 700 : 500}">${escapeXml(b.label)}</text>`,
      `<text x="${margin + inset}" y="${y + blockH - 20}" fill="${palette.muted}" font-family="system-ui, sans-serif" font-size="13">${escapeXml(b.kind)}</text>`,
    ].join("\n");
  }).join("\n");
  const isBad = scene.quality === "bad";
  const footerText = (isBad ? scene.violatedRuleIds : scene.appliedRuleIds).join(" · ");
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title description">`,
    `<title id="title">${escapeXml(scene.title)}</title>`,
    `<desc id="description">${escapeXml(`${scene.quality} ${scene.viewport} ${scene.state} example`)}</desc>`,
    `<rect width="${width}" height="${height}" fill="${palette.canvas}"/>`,
    `<text x="${margin}" y="${margin + 18}" fill="${isBad ? palette.bad : palette.accent}" font-family="ui-monospace, monospace" font-size="14" font-weight="700">${escapeXml(scene.state.toUpperCase())}</text>`,
    `<text x="${margin}" y="${margin + 58}" fill="${palette.text}" font-family="system-ui, sans-serif" font-size="${desktop ? 38 : 28}" font-weight="750">${escapeXml(scene.title)}</text>`,
    `<text x="${width - margin}" y="${margin + 18}" text-anchor="end" fill="${palette.accent}" font-family="system-ui, sans-serif" font-size="14" font-weight="700">${escapeXml(scene.primaryAction)}</text>`,
    blocks,
    `<text x="${margin}" y="${height - 28}" fill="${isBad ? palette.bad : palette.muted}" font-family="ui-monospace, monospace" font-size="12">${escapeXml(footerText)}</text>`,
    `</svg>`, "",
  ].join("\n");
};
