// Generates the README diagram: node scripts/diagram.mjs
// Color means one thing here: which commit a changed line ends up in.
import { mkdirSync, writeFileSync } from "node:fs";

const THEMES = {
  light: {
    heading: "#1f2328",
    muted: "#59636e",
    a: { fill: "#fce1c4", text: "#6f3200", accent: "#c2560a" },
    b: { fill: "#d4e6fc", text: "#0a3d7a", accent: "#1f6fd0" },
  },
  dark: {
    heading: "#f0f6fc",
    muted: "#9198a1",
    a: { fill: "#4a2a11", text: "#ffd3a8", accent: "#f0883e" },
    b: { fill: "#15355f", text: "#c4e0ff", accent: "#58a6ff" },
  },
};

const WIDTH = 880;
const COLUMN = 364;
const RIGHT = WIDTH - COLUMN;
const ROW = 28;
const PADDING = 8;
const RADIUS = 8;

const behavior = [
  ["-", "cache.delete(key);"],
  ["+", "cache.clear();"],
];
const mechanical = [
  ["→", "src/lib/cache.ts → src/state/cache.ts"],
  ["-", 'import { cache } from "@/lib/cache";'],
  ["+", 'import { cache } from "@/state/cache";'],
];
const bandHeight = (rows) => rows.length * ROW + PADDING * 2;

const TOP = 40;
const mixed = { b: TOP, a: TOP + bandHeight(mechanical) + 6 };
const split = { a: TOP, b: TOP + bandHeight(behavior) + 52 };
const HEIGHT = split.b + bandHeight(mechanical) + 2;

const escape = (text) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

/** One continuous shape: the lines in the diff, the flow, and the commit. */
function band(from, to, height, fill) {
  const middle = WIDTH / 2;
  const r = RADIUS;
  return `<path fill="${fill}" d="M${r} ${from}H${COLUMN}C${middle} ${from} ${middle} ${to} ${RIGHT} ${to}H${WIDTH - r}q${r} 0 ${r} ${r}v${height - 2 * r}q0 ${r} ${-r} ${r}H${RIGHT}C${middle} ${to + height} ${middle} ${from + height} ${COLUMN} ${from + height}H${r}q${-r} 0 ${-r} ${-r}v${2 * r - height}q0 ${-r} ${r} ${-r}z"/>`;
}

function lines(rows, x, top, color) {
  return rows
    .map(([sign, code], index) => {
      const y = top + PADDING + index * ROW + 19;
      if (sign === "→") return `<text class="code" x="${x + 14}" y="${y}" fill="${color}">${code}</text>`;
      return `<text class="code" x="${x + 14}" y="${y}" fill="${color}">${sign === "-" ? "−" : sign}</text><text class="code" x="${x + 32}" y="${y}" fill="${color}">${escape(code)}</text>`;
    })
    .join("\n  ");
}

function commitHeading(name, message, top, theme, accent) {
  const y = top - 13;
  return `<circle cx="${RIGHT + 7}" cy="${y - 5}" r="5" fill="none" stroke="${accent}" stroke-width="3"/>
  <text x="${RIGHT + 22}" y="${y}" fill="${theme.heading}"><tspan font-weight="600">Commit ${name}</tspan><tspan dx="10" fill="${theme.muted}">${message}</tspan></text>`;
}

function render(theme) {
  const { a, b } = theme;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" width="${WIDTH}" height="${HEIGHT}" role="img" aria-labelledby="title">
  <title id="title">One mixed diff separates into commit A, the cache logic change, and commit B, the file move and import update</title>
  <style>
    text { font-size: 14px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif; }
    .code { font-size: 13.5px; font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace; }
  </style>
  ${band(mixed.b, split.b, bandHeight(mechanical), b.fill)}
  ${band(mixed.a, split.a, bandHeight(behavior), a.fill)}
  <text x="0" y="${TOP - 13}" fill="${theme.heading}" font-weight="600">Working tree</text>
  ${lines(mechanical, 0, mixed.b, b.text)}
  ${lines(behavior, 0, mixed.a, a.text)}
  ${commitHeading("A", "Change cache invalidation", split.a, theme, a.accent)}
  ${lines(behavior, RIGHT, split.a, a.text)}
  ${commitHeading("B", "Move cache.ts, update imports", split.b, theme, b.accent)}
  ${lines(mechanical, RIGHT, split.b, b.text)}
</svg>
`;
}

const output = new URL("../assets/", import.meta.url);
mkdirSync(output, { recursive: true });
for (const [name, theme] of Object.entries(THEMES)) {
  writeFileSync(new URL(`diagram-${name}.svg`, output), render(theme));
}
