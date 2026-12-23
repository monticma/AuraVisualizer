/**
 * Palette reused from AuraVisualizer `webview/js/graph-config.js` (dependency-free),
 * so the VR surface speaks the same colour language as the VS Code panel.
 */
const LANGUAGE_COLORS: Record<string, string> = {
  c: '#4fc3f7',
  'c-source': '#4fc3f7',
  'c-header': '#81d4fa',
  cpp: '#0288d1',
  'cpp-source': '#0288d1',
  'cpp-header': '#4fc3f7',
  javascript: '#ffd54f',
  typescript: '#64b5f6',
  tsx: '#64b5f6',
  python: '#81c784',
  css: '#ce93d8',
  html: '#ff8a65',
  java: '#e57373',
  go: '#4dd0e1',
  rust: '#ffb74d',
  kotlin: '#b39ddb',
  ruby: '#ef5350',
  swift: '#ff7043',
  csharp: '#9c6ade',
  php: '#8892bf',
  vue: '#42b883',
  bash: '#89e051',
  lua: '#536dfe',
  documentation: '#b0bec5',
};

const LINK_COLORS: Record<string, string> = {
  include: '#4fc3f7',
  'system-include': '#4fc3f7',
  import: '#ffd54f',
  require: '#ffd54f',
  'from-import': '#ffd54f',
  'dynamic-import': '#ffd54f',
  script: '#ff8a65',
  stylesheet: '#ce93d8',
  'css-import': '#ce93d8',
  'css-url': '#ce93d8',
  asset: '#ffffff',
  'function-call': '#81c784',
  'global-use': '#4dd0e1',
  extends: '#f06292',
  implements: '#ba68c8',
  source: '#81c784',
  'doc-reference': '#b0bec5',
};

export const BACKGROUND = '#05080d';
export const FALLBACK_LANGUAGE = '#7d8fa3';
export const FALLBACK_LINK = '#8aa0b5';

export function languageColor(language: string): string {
  return LANGUAGE_COLORS[language] ?? FALLBACK_LANGUAGE;
}

/** The channel colour when the language is known; `null` lets the City fall back to height. */
export function knownLanguageColor(language: string): string | null {
  return LANGUAGE_COLORS[language] ?? null;
}

export function linkColor(type: string): string {
  return LINK_COLORS[type] ?? FALLBACK_LINK;
}

/**
 * Community palette — the same 16 colours as `GROUP_COLORS` in the webview, in the same
 * order, so a community is the same colour in VS Code and in the headset.
 */
const COMMUNITY_COLORS = [
  '#ef5350', '#ab47bc', '#42a5f5', '#26a69a',
  '#66bb6a', '#ffa726', '#ec407a', '#7e57c2',
  '#29b6f6', '#26c6da', '#9ccc65', '#ffca28',
  '#8d6e63', '#78909c', '#5c6bc0', '#d4e157',
];

/** Documents have no community, and neither do files the Louvain pass left alone. */
export const FALLBACK_COMMUNITY = '#8d9bab';

export function communityColor(community: number | undefined): string {
  if (community === undefined || community === null) return FALLBACK_COMMUNITY;
  return COMMUNITY_COLORS[community % COMMUNITY_COLORS.length];
}

/** City ramp — the webview's `RAMP`, low (cold) to high (hot). */
const CITY_RAMP = ['#5b6b82', '#2f8f9d', '#e0b53a', '#d1462f'];
/** The bounded top band of the city, the only place the hottest red appears. */
export const CITY_HOT = '#d1462f';

function hexToRgb(hex: string): [number, number, number] {
  const match = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  if (!match) return [255, 255, 255];
  return [parseInt(match[1], 16), parseInt(match[2], 16), parseInt(match[3], 16)];
}

/** Same interpolation as `rampColor` in the webview, so a tier has the same colour. */
export function cityRampColor(t: number): string {
  const clamped = Math.max(0, Math.min(1, t));
  const scaled = clamped * (CITY_RAMP.length - 1);
  const low = Math.min(Math.floor(scaled), CITY_RAMP.length - 2);
  const frac = scaled - low;
  const a = hexToRgb(CITY_RAMP[low]);
  const b = hexToRgb(CITY_RAMP[low + 1]);
  const r = Math.round(a[0] + (b[0] - a[0]) * frac);
  const g = Math.round(a[1] + (b[1] - a[1]) * frac);
  const bl = Math.round(a[2] + (b[2] - a[2]) * frac);
  return `rgb(${r},${g},${bl})`;
}

/** "Grey glass": keep a hint of the colour, drain it to a flat grey (docs, data, config, assets). */
export function greyedColor(color: string): string {
  const [r, g, b] = hexToRgb(color);
  const luma = (0.3 * r + 0.59 * g + 0.11 * b) / 255;
  const grey = Math.round((luma * 0.55 + 0.12) * 255);
  return `rgb(${grey},${grey},${grey})`;
}

/** Architecture layer palette — the webview's `LAYER_COLORS`, in the same order. */
const LAYER_COLORS = [
  '#4fc3f7', '#ffb74d', '#81c784', '#ba68c8',
  '#f06292', '#4db6ac', '#ffd54f', '#9575cd',
  '#a1887f', '#90a4ae', '#7986cb', '#aed581',
];

/** Same hash as `layerColor(name)` in the webview: a name is always the same colour. */
export function layerColor(name: string | undefined): string {
  if (!name) return '#90a4ae';
  if (name === 'unlayered') return '#78909c';
  let hash = 0;
  for (let index = 0; index < name.length; index += 1) {
    hash = ((hash << 5) - hash + name.charCodeAt(index)) | 0;
  }
  return LAYER_COLORS[Math.abs(hash) % LAYER_COLORS.length];
}

/** Risk channel: bucket carries the meaning, the shade carries the magnitude (webview). */
export function riskColor(bucket: string | undefined, score: number | undefined): string {
  const base =
    bucket === 'high'
      ? '#f85149'
      : bucket === 'medium'
        ? '#d29922'
        : bucket === 'low'
          ? '#3fb950'
          : '';
  if (!base) return '#39424e';
  const value = typeof score === 'number' && Number.isFinite(score) ? score : 0;
  const k = 0.72 + 0.28 * Math.max(0, Math.min(1, value / 100));
  const [r, g, b] = hexToRgb(base);
  return `rgb(${Math.round(r * k)},${Math.round(g * k)},${Math.round(b * k)})`;
}

/** Selection relation colours, shared with the webview's `colourFor`. */
export const CITY_SELECTED = '#ffffff';
/** A dependency of the selection (selected → X). */
export const CITY_REL_OUT = '#4fc3f7';
/** A dependent of the selection (X → selected). */
export const CITY_REL_IN = '#e0b53a';
/** Both directions. */
export const CITY_REL_BETWEEN = '#ba68c8';
/** Anything unrelated, while a building is selected. */
export const CITY_REL_NONE = '#39424e';
