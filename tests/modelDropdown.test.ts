import { describe, expect, it } from 'vitest';
import {
  MODEL_SEARCH_THRESHOLD,
  filterModelIds,
  pickSelectedModel,
  shouldShowModelSearch,
} from '../src/utils/modelDropdown';

describe('model dropdown helpers', () => {
  it('shows search input only when more than 5 models are available', () => {
    expect(MODEL_SEARCH_THRESHOLD).toBe(5);
    expect(shouldShowModelSearch([])).toBe(false);
    expect(shouldShowModelSearch(['m1'])).toBe(false);
    expect(shouldShowModelSearch(['m1', 'm2', 'm3', 'm4', 'm5'])).toBe(false);
    expect(shouldShowModelSearch(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'])).toBe(true);
    expect(shouldShowModelSearch(Array.from({ length: 20 }, (_, i) => `model-${i}`))).toBe(true);
  });

  it('filters models case-insensitively with multi-token queries', () => {
    const models = [
      'deepseek-flash',
      'deepseek-v4-pro',
      'gpt-4o-mini',
      'gpt-4.1-mini',
      'qwen3-max-instruct',
      'gemini-2.5-flash',
    ];
    expect(filterModelIds(models, '')).toEqual(models);
    expect(filterModelIds(models, '   ')).toEqual(models);
    expect(filterModelIds(models, 'FLASH')).toEqual(['deepseek-flash', 'gemini-2.5-flash']);
    expect(filterModelIds(models, 'gpt mini')).toEqual(['gpt-4o-mini', 'gpt-4.1-mini']);
    expect(filterModelIds(models, 'claude')).toEqual([]);
  });

  it('keeps valid selected model or picks deepseek-flash / first available model', () => {
    expect(pickSelectedModel('deepseek-v4-pro', ['deepseek-flash', 'deepseek-v4-pro'])).toBe('deepseek-v4-pro');
    expect(pickSelectedModel('missing-model', ['gpt-4o', 'deepseek-flash'])).toBe('deepseek-flash');
    expect(pickSelectedModel('', ['claude-3-7-sonnet', 'gpt-4o'])).toBe('claude-3-7-sonnet');
    expect(pickSelectedModel('deepseek-flash', [])).toBe('');
  });
});
