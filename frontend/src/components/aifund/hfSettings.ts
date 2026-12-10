/**
 * LocalStorage-backed user settings for the AI Fund panels: chosen model,
 * provider, and the analyst selection.
 */
const KEY = 'aifund:settings:v1';

export interface HfSettings {
  modelName: string;
  modelProvider: string;
  selectedAnalysts: string[];
  defaultTickers: string[];
}

const DEFAULTS: HfSettings = {
  modelName: 'claude-sonnet-4-5',
  modelProvider: 'Anthropic',
  selectedAnalysts: ['warren_buffett', 'charlie_munger', 'fundamentals_analyst', 'sentiment_analyst'],
  defaultTickers: ['AAPL', 'MSFT'],
};

export function loadSettings(): HfSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return DEFAULTS;
    const parsed = JSON.parse(raw) as Partial<HfSettings>;
    return { ...DEFAULTS, ...parsed };
  } catch {
    return DEFAULTS;
  }
}

export function saveSettings(s: HfSettings): void {
  localStorage.setItem(KEY, JSON.stringify(s));
}

export const HF_DEFAULTS = DEFAULTS;
