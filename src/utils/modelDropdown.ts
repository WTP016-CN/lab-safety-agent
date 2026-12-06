export const MODEL_SEARCH_THRESHOLD = 5;

export function shouldShowModelSearch(models: readonly string[]): boolean {
  return models.length > MODEL_SEARCH_THRESHOLD;
}

export function filterModelIds(models: readonly string[], query: string): string[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [...models];
  return models.filter((model) => {
    const normalized = model.toLowerCase();
    return tokens.every((token) => normalized.includes(token));
  });
}

export function pickSelectedModel(currentModel: string, models: readonly string[]): string {
  if (models.length === 0) return '';
  const trimmed = currentModel.trim();
  if (trimmed && models.includes(trimmed)) return trimmed;
  return models.find((id) => id === 'deepseek-flash') ?? models[0];
}
