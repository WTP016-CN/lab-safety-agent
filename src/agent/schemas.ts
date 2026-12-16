import { z } from 'zod';
import type { AiAuditResult, ParseResult, SafetyDraft } from './types';

const nonEmpty = z.string().trim().min(1);
const RISK_LEVEL_ALIASES: Record<string, 'low' | 'medium' | 'high'> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  低: 'low',
  低危: 'low',
  低风险: 'low',
  中: 'medium',
  中危: 'medium',
  中风险: 'medium',
  高: 'high',
  高危: 'high',
  高风险: 'high',
};
const riskLevel = z.preprocess((value) => {
  if (typeof value !== 'string') return value;
  const key = value.trim().toLowerCase();
  return RISK_LEVEL_ALIASES[key] ?? key;
}, z.enum(['low', 'medium', 'high']));

const HAZARD_TAGS = [
  'strong_acid',
  'concentrated_sulfuric_acid',
  'strong_base',
  'strong_oxidizer',
  'organic_reducer',
  'cyanide',
  'sulfide',
  'fluoride',
  'hydrofluoric_acid',
  'mercury',
  'chromium_vi',
  'heavy_metal',
  'halogenated_organic',
  'nonhalogenated_organic',
] as const;
const hazardTag = z.enum(HAZARD_TAGS);
const HAZARD_TAG_ALIASES: Record<string, (typeof HAZARD_TAGS)[number]> = {
  non_halogenated_organic: 'nonhalogenated_organic',
};

/** Models often emit `null` or `""` for unknown optional fields; treat both as absent. */
const blankToUndefined = (value: unknown) =>
  value === null || (typeof value === 'string' && !value.trim()) ? undefined : value;

const coerceBoolean = (value: unknown): unknown => {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  return value;
};

const optionalBoolean = z.preprocess(
  (value) => (value === null || value === undefined ? undefined : coerceBoolean(value)),
  z.boolean().optional(),
);

const defaultTrueBoolean = z.preprocess(
  (value) => (value === null || value === undefined ? undefined : coerceBoolean(value)),
  z.boolean().default(true),
);

const optionalText = z.preprocess((value) => {
  const cleaned = blankToUndefined(value);
  if (typeof cleaned === 'number' && Number.isFinite(cleaned)) return String(cleaned);
  return cleaned;
}, nonEmpty.optional());

const optionalNumber = z.preprocess((value) => {
  const cleaned = blankToUndefined(value);
  if (cleaned === undefined) return undefined;
  if (typeof cleaned === 'number') return cleaned;
  if (typeof cleaned === 'string') {
    const match = cleaned.trim().match(/^(-?\d+(?:\.\d+)?)\s*(?:°\s*C|℃|摄氏度|度|C)?$/i);
    if (match) return Number(match[1]);
    // Ignore non-numeric descriptive strings (e.g. "室温", "未知", "100-120℃") since
    // `description` keeps the original wording and `temperatureC` is optional metadata.
    return undefined;
  }
  return cleaned;
}, z.number().finite().optional());

const positiveInt = z.preprocess((value) => {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return value;
}, z.number().int().positive());

const OPEN_BRACKETS = new Set(['(', '（', '[', '【', '{']);
const CLOSE_BRACKETS = new Set([')', '）', ']', '】', '}']);
const ITEM_DELIMITERS = new Set([',', '，', '、', ';', '；', '\n', '\r']);

/**
 * Splits a delimiter-separated string into trimmed non-empty items while preserving
 * commas inside brackets (`浓硫酸（98%，30 mL）`) and IUPAC locants (`1,2-二氯乙烷`).
 */
function splitItemString(raw: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let current = '';

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (OPEN_BRACKETS.has(ch)) {
      depth += 1;
      current += ch;
    } else if (CLOSE_BRACKETS.has(ch)) {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (depth === 0 && ITEM_DELIMITERS.has(ch)) {
      if (
        ch === ','
        && i > 0
        && /[0-9A-Za-z]/.test(raw[i - 1])
        && /^[0-9A-Za-z]+(?:,[0-9A-Za-z]+)*-/.test(raw.slice(i + 1))
      ) {
        current += ch;
        continue;
      }
      const trimmed = current.trim();
      if (trimmed) items.push(trimmed);
      current = '';
    } else {
      current += ch;
    }
  }

  const tail = current.trim();
  if (tail) items.push(tail);
  return items;
}

function splitLineString(raw: string): string[] {
  return raw
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Models often collapse string arrays (e.g. `reagents.*.hazards`, `riskReasons`, `issues`)
 * into a single string, or include `null`/blank entries. Normalize both into `string[]`.
 */
function normalizeStringArray(value: unknown, splitString: (raw: string) => string[]): unknown {
  if (value === null || value === undefined) return [];
  if (typeof value === 'string') return splitString(value);
  if (Array.isArray(value)) {
    const cleaned: unknown[] = [];
    for (const entry of value) {
      if (entry === null || entry === undefined) continue;
      if (typeof entry === 'string') {
        const trimmed = entry.trim();
        if (trimmed) cleaned.push(trimmed);
      } else {
        cleaned.push(entry);
      }
    }
    return cleaned;
  }
  return value;
}

const itemStringList = (min = 0) =>
  z.preprocess(
    (value) => normalizeStringArray(value, splitItemString),
    min > 0 ? z.array(nonEmpty).min(min) : z.array(nonEmpty),
  );

const lineStringList = (min = 0) =>
  z.preprocess(
    (value) => normalizeStringArray(value, splitLineString),
    min > 0 ? z.array(nonEmpty).min(min) : z.array(nonEmpty),
  );

/** Arrays that may legitimately be empty: accept `null` as `[]`. */
const list = <T extends z.ZodTypeAny>(item: T) =>
  z.preprocess((value) => value ?? [], z.array(item));

/**
 * Hazard tags are display metadata (local rules re-derive hazards from names),
 * so unknown tags are dropped instead of failing the whole step.
 */
const hazardTagList = z.preprocess((value) => {
  if (value === null || value === undefined) return [];
  const rawItems =
    typeof value === 'string'
      ? value.split(/[\s,，、;；|/]+/)
      : Array.isArray(value)
        ? value
        : null;
  if (!rawItems) return value;
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const rawTag of rawItems) {
    if (typeof rawTag !== 'string') continue;
    const normalized = rawTag.trim().toLowerCase();
    const mapped = HAZARD_TAG_ALIASES[normalized] ?? normalized;
    if ((HAZARD_TAGS as readonly string[]).includes(mapped) && !seen.has(mapped)) {
      seen.add(mapped);
      tags.push(mapped);
    }
  }
  return tags;
}, z.array(hazardTag));

const reagentSchema = z.object({
  name: nonEmpty,
  cas: optionalText,
  concentration: optionalText,
  amount: optionalText,
  categories: hazardTagList,
  hazards: itemStringList(),
});

const CONDITION_TYPES = ['heating', 'digestion', 'reflux', 'evaporation', 'sealed', 'other'] as const;
const conditionType = z.preprocess((value) => {
  if (value === null || value === undefined) return 'other';
  if (typeof value !== 'string') return value;
  const normalized = value.trim().toLowerCase();
  return (CONDITION_TYPES as readonly string[]).includes(normalized) ? normalized : 'other';
}, z.enum(CONDITION_TYPES));

const conditionSchema = z.object({
  type: conditionType,
  description: nonEmpty,
  temperatureC: optionalNumber,
  duration: optionalText,
});

const questionControl = z.preprocess((value) => {
  if (typeof value !== 'string') return value;
  const normalized = value.trim().toLowerCase();
  if (['single', 'radio', 'single_select', 'single-select', '单选'].includes(normalized)) return 'single';
  if (['multi', 'multiple', 'checkbox', 'multi_select', 'multi-select', '多选'].includes(normalized)) return 'multi';
  return normalized;
}, z.enum(['single', 'multi']));

const questionOptionSchema = z.preprocess((value) => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? { value: trimmed, label: trimmed } : value;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const rawValue = blankToUndefined(typeof obj.value === 'number' ? String(obj.value) : obj.value);
    const rawLabel = blankToUndefined(typeof obj.label === 'number' ? String(obj.label) : obj.label);
    return {
      ...obj,
      value: rawValue ?? rawLabel,
      label: rawLabel ?? rawValue,
    };
  }
  return value;
}, z.object({ value: nonEmpty, label: nonEmpty }));

const questionSchema = z.object({
  id: nonEmpty,
  prompt: nonEmpty,
  control: questionControl,
  options: z.array(questionOptionSchema).min(2).max(10),
  required: defaultTrueBoolean,
  allowSupplement: defaultTrueBoolean,
  rationale: z.preprocess(blankToUndefined, nonEmpty.default('补充关键安全条件以完成风险评估')),
});

function unwrapSingleObject(raw: unknown, expectedKeys: readonly string[]): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (
    keys.length === 1
    && !expectedKeys.some((key) => key in obj)
    && obj[keys[0]]
    && typeof obj[keys[0]] === 'object'
    && !Array.isArray(obj[keys[0]])
  ) {
    return obj[keys[0]];
  }
  return obj;
}

function normalizeParseInput(raw: unknown): unknown {
  const unwrapped = unwrapSingleObject(raw, ['experimentSummary', 'next_action', 'nextAction']);
  if (!unwrapped || typeof unwrapped !== 'object' || Array.isArray(unwrapped)) return unwrapped;
  const obj = unwrapped as Record<string, unknown>;
  const rawNextAction = 'next_action' in obj ? obj.next_action : obj.nextAction;
  const normalizedAction =
    typeof rawNextAction === 'string' ? rawNextAction.trim().toUpperCase() : rawNextAction;
  const rawQuestions = 'missing_questions' in obj ? obj.missing_questions : obj.missingQuestions;
  return {
    ...obj,
    ...(rawNextAction !== undefined ? { next_action: normalizedAction } : {}),
    // Ignore stale/malformed `missing_questions` when the model already decided to GENERATE.
    ...(normalizedAction === 'GENERATE'
      ? { missing_questions: [] }
      : rawQuestions !== undefined
        ? { missing_questions: rawQuestions }
        : {}),
  };
}

export const parseResultSchema: z.ZodType<ParseResult, z.ZodTypeDef, unknown> = z.preprocess(
  normalizeParseInput,
  z
    .object({
      experimentSummary: nonEmpty,
      reagents: list(reagentSchema),
      conditions: list(conditionSchema),
      initialRisk: riskLevel,
      riskReasons: lineStringList(1),
      informationComplete: optionalBoolean,
      next_action: z.enum(['CLARIFY', 'GENERATE']),
      missing_questions: list(questionSchema),
    })
    .transform((value): ParseResult => ({
      ...value,
      // Keep `informationComplete` consistent with `next_action` even if the LLM contradicts itself.
      informationComplete: value.next_action === 'GENERATE',
      missing_questions: value.next_action === 'GENERATE' ? [] : value.missing_questions,
    }))
    .superRefine((value, context) => {
      if (value.next_action === 'CLARIFY' && value.missing_questions.length === 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['missing_questions'],
          message: 'CLARIFY 分支必须提供至少一个追问问题',
        });
      }
      if (value.next_action === 'GENERATE' && value.reagents.length === 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['reagents'],
          message: 'GENERATE 分支必须至少识别出一种试剂',
        });
      }
    }),
);

const compatibilitySchema = z.object({
  id: z.preprocess(blankToUndefined, nonEmpty.default('compat_auto')),
  severity: riskLevel,
  reagents: itemStringList(2),
  hazard: nonEmpty,
  reaction: nonEmpty,
  prevention: nonEmpty,
  relatedRuleId: optionalText,
});

const ppeSchema = z.object({
  requiredPpe: z
    .array(
      z.object({
        item: nonEmpty,
        specification: nonEmpty,
        reason: nonEmpty,
      }),
    )
    .min(1),
  ventilation: nonEmpty,
  additionalControls: lineStringList(),
});

const sopSchema = z.object({
  order: positiveInt,
  title: nonEmpty,
  actions: lineStringList(1),
  safetyNotes: lineStringList(),
});

const emergencySchema = z.object({
  scenario: nonEmpty,
  immediateActions: lineStringList(1),
});

const WASTE_CATEGORIES = [
  'inorganic_acid',
  'alkali',
  'heavy_metal',
  'chromium',
  'mercury',
  'fluoride',
  'cyanide',
  'sulfide',
  'halogenated_organic',
  'non_halogenated_organic',
  'contaminated_solid',
  'other',
] as const;
const WASTE_CATEGORY_ALIASES: Record<string, (typeof WASTE_CATEGORIES)[number]> = {
  nonhalogenated_organic: 'non_halogenated_organic',
  'non-halogenated_organic': 'non_halogenated_organic',
  'heavy-metal': 'heavy_metal',
  'inorganic-acid': 'inorganic_acid',
  'halogenated-organic': 'halogenated_organic',
  'contaminated-solid': 'contaminated_solid',
};
const wasteCategory = z.preprocess((value) => {
  if (typeof value !== 'string') return value;
  const key = value.trim().toLowerCase();
  return WASTE_CATEGORY_ALIASES[key] ?? key;
}, z.enum(WASTE_CATEGORIES));

const wasteStreamSchema = z.object({
  id: nonEmpty,
  category: wasteCategory,
  bucketLabel: nonEmpty,
  mainComponents: itemStringList(1),
  hazardTags: hazardTagList,
  forbiddenItems: itemStringList(1),
  containerSpec: nonEmpty,
  storageNotes: nonEmpty,
});

const dispositionSchema = z.object({
  reagentName: nonEmpty,
  destination: z.preprocess(
    (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value),
    z.enum(['waste_stream', 'reacted_or_consumed', 'not_used']),
  ),
  wasteStreamId: optionalText,
  note: nonEmpty,
});

export const safetyDraftSchema: z.ZodType<SafetyDraft, z.ZodTypeDef, unknown> = z.preprocess(
  (raw) => unwrapSingleObject(raw, ['wasteStreams', 'sop', 'reagentDisposition']),
  z
    .object({
      draftId: z.preprocess(blankToUndefined, nonEmpty.default('draft_auto')),
      attempt: z.preprocess((value) => {
        const cleaned = blankToUndefined(value);
        if (cleaned === undefined) return 1;
        if (typeof cleaned === 'string' && /^\d+$/.test(cleaned.trim())) return Number(cleaned.trim());
        return cleaned;
      }, z.number().int().positive()),
      riskLevel,
      riskRationale: lineStringList(1),
      compatibilityWarnings: list(compatibilitySchema),
      ppe: ppeSchema,
      sop: z.array(sopSchema).min(1),
      emergencyProcedures: z.array(emergencySchema).min(1),
      wasteStreams: z.array(wasteStreamSchema).min(1),
      reagentDisposition: z.array(dispositionSchema).min(1),
      checklist: lineStringList(1),
    })
    .transform((value): SafetyDraft => ({
      ...value,
      // Models often fill `wasteStreamId: "无" / "none"` when `destination !== "waste_stream"`.
      reagentDisposition: value.reagentDisposition.map((item) =>
        item.destination === 'waste_stream'
          ? item
          : { reagentName: item.reagentName, destination: item.destination, note: item.note },
      ),
    }))
    .superRefine((value, context) => {
      const streamIds = new Set(value.wasteStreams.map((stream) => stream.id));
      if (streamIds.size !== value.wasteStreams.length) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['wasteStreams'],
          message: 'wasteStreams.id 不能重复',
        });
      }

      value.sop.forEach((step, index) => {
        if (step.order !== index + 1) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['sop', index, 'order'],
            message: 'SOP order 必须从 1 开始连续递增',
          });
        }
      });

      value.reagentDisposition.forEach((item, index) => {
        if (item.destination === 'waste_stream' && !item.wasteStreamId) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['reagentDisposition', index, 'wasteStreamId'],
            message: '进入废液的试剂必须填写 wasteStreamId',
          });
        }
        if (item.wasteStreamId && !streamIds.has(item.wasteStreamId)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['reagentDisposition', index, 'wasteStreamId'],
            message: `引用了不存在的废液桶 ${item.wasteStreamId}`,
          });
        }
      });
    }),
);

export const aiAuditResultSchema: z.ZodType<AiAuditResult, z.ZodTypeDef, unknown> = z.preprocess(
  (raw) => unwrapSingleObject(raw, ['passed', 'issues']),
  z
    .object({
      passed: z.preprocess(coerceBoolean, z.boolean()),
      issues: lineStringList(),
    })
    .superRefine((value, context) => {
      if (!value.passed && value.issues.length === 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['issues'],
          message: '审核未通过时必须说明问题',
        });
      }
    }),
);

export class AgentOutputError extends Error {
  readonly code: 'invalid_json' | 'schema_validation';
  readonly detail: string;

  constructor(
    code: 'invalid_json' | 'schema_validation',
    message: string,
    detail: string,
  ) {
    super(message);
    this.name = 'AgentOutputError';
    this.code = code;
    this.detail = detail;
  }
}

/** Removes `<think>` reasoning blocks, markdown fences, and isolates the JSON object. */
export function cleanJsonText(raw: string): string {
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const danglingClose = text.lastIndexOf('</think>');
  if (danglingClose >= 0) {
    text = text.slice(danglingClose + '</think>'.length).trim();
  }

  const fenced = text.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fenced?.[1]) {
    text = fenced[1].trim();
  }

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    text = text.slice(start, end + 1);
  }
  return text;
}

export function parseAgentJson(raw: string): unknown {
  const cleaned = cleanJsonText(raw);
  try {
    return JSON.parse(cleaned);
  } catch (error) {
    const message = error instanceof Error ? error.message : '未知 JSON 错误';
    throw new AgentOutputError(
      'invalid_json',
      '模型返回内容不是有效 JSON，请重试本步骤。',
      message,
    );
  }
}

function validate<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, raw: string): T {
  const json = parseAgentJson(raw);
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .slice(0, 8)
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
      .join('；');
    const receivedKeys =
      json && typeof json === 'object' && !Array.isArray(json)
        ? Object.keys(json as Record<string, unknown>).slice(0, 10)
        : [];
    const detail = receivedKeys.length
      ? `${summary}（实际返回键：${receivedKeys.join(', ')}）`
      : summary;
    throw new AgentOutputError(
      'schema_validation',
      '模型返回的 JSON 结构不符合安全审查协议，请重试本步骤。',
      detail,
    );
  }
  return parsed.data;
}

export function validateParseResult(raw: string): ParseResult {
  return validate(parseResultSchema, raw);
}

export function validateSafetyDraft(raw: string): SafetyDraft {
  return validate(safetyDraftSchema, raw);
}

export function validateAiAuditResult(raw: string): AiAuditResult {
  return validate(aiAuditResultSchema, raw);
}
