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

export function linkColor(type: string): string {
  return LINK_COLORS[type] ?? FALLBACK_LINK;
}
