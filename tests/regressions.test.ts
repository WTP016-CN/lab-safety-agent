import { describe, expect, it, vi } from 'vitest';
import type { ExperimentInput, SafetyDraft, WasteStream } from '../src/agent/types';
import { inferHazardTags, isKnownReagent, lookupCatalogEntry, parseReagentList } from '../src/rules/reagentCatalog';
import { auditSafetyDraft } from '../src/rules/safetyRules';
import { validateAiAuditResult, validateParseResult, validateSafetyDraft } from '../src/agent/schemas';
import { CLARIFY_SYSTEM_PROMPT, buildClarifyUserPrompt } from '../src/agent/prompts';
import { LlmEngine, LlmRequestError } from '../src/agent/llmClient';
import { buildMarkdown } from '../src/utils/exportReport';
import { createSession } from '../src/agent/stateMachine';

describe('catalog matching regressions', () => {
  it('does not tag sulfate salts as concentrated sulfuric acid', () => {
    expect(inferHazardTags('硫酸汞')).toEqual(expect.arrayContaining(['mercury', 'heavy_metal']));
    expect(inferHazardTags('硫酸汞')).not.toContain('strong_acid');
    expect(inferHazardTags('硫酸银')).not.toContain('concentrated_sulfuric_acid');
    expect(inferHazardTags('硫酸亚铁铵')).toEqual([]);
    expect(inferHazardTags('硝酸银')).not.toContain('strong_acid');
  });

  it('still detects the acid itself and mixtures in one string', () => {
    expect(inferHazardTags('浓硫酸')).toContain('concentrated_sulfuric_acid');
    expect(inferHazardTags('硫酸（1+1）')).toContain('strong_acid');
    expect(inferHazardTags('硫酸银（溶于浓硫酸）')).toEqual(
      expect.arrayContaining(['heavy_metal', 'strong_acid']),
    );
  });

  it('matches ASCII formulas only on word boundaries', () => {
    expect(inferHazardTags('KI')).toEqual([]);
    expect(isKnownReagent('ki')).toBe(true);
    expect(inferHazardTags('Kit buffer')).toEqual([]);
    expect(isKnownReagent('Kit buffer')).toBe(false);
    expect(inferHazardTags('HClO4')).toEqual(expect.arrayContaining(['strong_oxidizer']));
    expect(lookupCatalogEntry('HClO4')?.cas).toBe('7601-90-3');
    expect(inferHazardTags('shift buffer')).not.toContain('hydrofluoric_acid');
  });

  it('looks up the first-named reagent for CAS/hazards', () => {
    expect(parseReagentList('硫酸银（溶于浓硫酸）')[0].cas).toBe('10294-26-3');
    expect(parseReagentList('硫酸汞（0.4 g）')[0].cas).toBe('7783-35-9');
  });
});

const baseStream: WasteStream = {
  id: 'w1',
  category: 'heavy_metal',
  bucketLabel: '含铬含汞酸性重金属废液',
  mainComponents: ['重铬酸钾', '浓硫酸', '硫酸汞'],
  hazardTags: ['chromium_vi', 'mercury', 'heavy_metal', 'strong_acid'],
  forbiddenItems: ['含卤有机废液'],
  containerSpec: '桶',
  storageNotes: '通风',
};

const makeDraft = (overrides: Partial<SafetyDraft> = {}): SafetyDraft => ({
  draftId: 'd', attempt: 1, riskLevel: 'high', riskRationale: ['r'], compatibilityWarnings: [],
  ppe: { requiredPpe: [{ item: 'a', specification: 'b', reason: 'c' }], ventilation: 'v', additionalControls: [] },
  sop: [{ order: 1, title: 't', actions: ['a'], safetyNotes: [] }],
  emergencyProcedures: [{ scenario: 's', immediateActions: ['a'] }],
  wasteStreams: [baseStream],
  reagentDisposition: [{ reagentName: '重铬酸钾', destination: 'waste_stream', wasteStreamId: 'w1', note: 'n' }],
  checklist: ['c'],
  ...overrides,
});

describe('safety rule regressions', () => {
  it('checks every forbidden keyword, not just the first one', () => {
    const input: ExperimentInput = { name: 'x', procedure: 'x', reagentListText: '氢氧化钠' };
    const draft = makeDraft({
      wasteStreams: [{ ...baseStream, mainComponents: ['氢氧化钠'], category: 'alkali', hazardTags: [], forbiddenItems: ['含汞或强碱废液'] }],
      reagentDisposition: [{ reagentName: '氢氧化钠', destination: 'waste_stream', wasteStreamId: 'w1', note: 'n' }],
    });
    expect(auditSafetyDraft(input, draft).issues.some((i) => i.ruleId === 'SAFE-010')).toBe(true);
  });

  it('a blank disposition name does not cover an undisposed dangerous reagent', () => {
    const input: ExperimentInput = { name: 'x', procedure: 'x', reagentListText: '氰化钾' };
    const draft = makeDraft({
      wasteStreams: [{ ...baseStream, mainComponents: ['废水'], category: 'other', hazardTags: [] }],
      reagentDisposition: [{ reagentName: '酸', destination: 'reacted_or_consumed', note: 'n' }],
    });
    expect(auditSafetyDraft(input, draft).issues.some((i) => i.ruleId === 'SAFE-009')).toBe(true);
  });
});

describe('schema robustness', () => {
  it('accepts null / blank optional fields and drops unknown hazard tags', () => {
    const parsed = validateParseResult(JSON.stringify({
      experimentSummary: 's',
      reagents: [{ name: 'X', cas: '', concentration: null, categories: ['strong_acid', 'toxic'], hazards: null }],
      conditions: [{ type: 'heating', description: 'd', temperatureC: '80' }],
      initialRisk: 'high', riskReasons: ['r'], informationComplete: true, next_action: 'GENERATE', missing_questions: null,
    }));
    expect(parsed.reagents[0]).toEqual({ name: 'X', categories: ['strong_acid'], hazards: [] });
    expect(parsed.conditions[0].temperatureC).toBe(80);
    expect(parsed.missing_questions).toEqual([]);
  });

  it('treats a blank wasteStreamId as missing', () => {
    const raw = makeDraft({ reagentDisposition: [{ reagentName: 'a', destination: 'not_used', wasteStreamId: '', note: 'n' }] });
    expect(validateSafetyDraft(JSON.stringify(raw)).reagentDisposition[0].wasteStreamId).toBeUndefined();
  });

  it('includes full ParseResult schema in CLARIFY prompt and normalizes wrapped or camelCase ParseResult', () => {
    expect(CLARIFY_SYSTEM_PROMPT).toContain('"experimentSummary"');
    expect(CLARIFY_SYSTEM_PROMPT).toContain('"initialRisk"');
    expect(CLARIFY_SYSTEM_PROMPT).toContain('"riskReasons"');
    expect(CLARIFY_SYSTEM_PROMPT).toContain('"next_action"');

    const session = createSession({ name: '土壤消解', procedure: '混合酸消解', reagentListText: '硝酸' });
    const clarifyPrompt = buildClarifyUserPrompt({
      ...session,
      parse: {
        experimentSummary: '土壤混合酸消解',
        reagents: [{ name: '硝酸', categories: ['strong_acid'], hazards: ['强腐蚀'] }],
        conditions: [],
        initialRisk: 'high',
        riskReasons: ['强酸消解'],
        informationComplete: false,
        next_action: 'CLARIFY',
        missing_questions: [],
      },
    });
    expect(clarifyPrompt).toContain('"previousParse"');
    expect(clarifyPrompt).toContain('硝酸');

    const normalized = validateParseResult(JSON.stringify({
      result: {
        experimentSummary: '已补充条件',
        reagents: [{ name: '硝酸', categories: ['strong_acid'], hazards: ['强腐蚀'] }],
        conditions: [],
        initialRisk: 'high',
        riskReasons: ['强酸消解'],
        nextAction: 'GENERATE',
        missingQuestions: [],
      },
    }));
    expect(normalized.next_action).toBe('GENERATE');
    expect(normalized.informationComplete).toBe(true);
  });

  it('normalizes string hazards/categories/riskReasons and descriptive temperatures in ParseResult', () => {
    const parsed = validateParseResult(JSON.stringify({
      experimentSummary: '多试剂水样分析实验',
      reagents: [
        { name: '浓硫酸', categories: 'strong_acid, concentrated_sulfuric_acid', hazards: '强腐蚀性，稀释剧烈放热' },
        { name: '重铬酸钾', categories: 'strong_oxidizer、chromium_vi', hazards: '六价铬致癌；强氧化性' },
        { name: '硫酸汞', categories: ['mercury', 'heavy_metal'], hazards: '高毒、汞环境累积' },
        { name: '氢氟酸', categories: 'hydrofluoric_acid', hazards: '深度组织腐蚀（渗透性强，易致低钙血症）、剧毒' },
        { name: '1,2-二氯乙烷', categories: 'halogenated_organic', hazards: '含卤有机废液，1,2-二氯乙烷易挥发' },
        { name: '正己烷', categories: 'non_halogenated_organic', hazards: '易燃' },
        { name: '碘化钾', categories: '', hazards: '' },
        { name: '氯化钠' },
      ],
      conditions: [
        { type: 'reflux', description: '回流加热', temperatureC: '150℃', duration: 2 },
        { type: null, description: '常温静置', temperatureC: '室温' },
      ],
      initialRisk: '高危',
      riskReasons: '含六价铬、汞及强酸体系\n高温回流存在飞溅风险',
      informationComplete: null,
      next_action: 'generate',
      missing_questions: '无',
    }));

    expect(parsed.reagents).toHaveLength(8);
    expect(parsed.reagents[0].categories).toEqual(['strong_acid', 'concentrated_sulfuric_acid']);
    expect(parsed.reagents[0].hazards).toEqual(['强腐蚀性', '稀释剧烈放热']);
    expect(parsed.reagents[1].hazards).toEqual(['六价铬致癌', '强氧化性']);
    expect(parsed.reagents[3].hazards).toEqual(['深度组织腐蚀（渗透性强，易致低钙血症）', '剧毒']);
    expect(parsed.reagents[4].hazards).toEqual(['含卤有机废液', '1,2-二氯乙烷易挥发']);
    expect(parsed.reagents[5].categories).toEqual(['nonhalogenated_organic']);
    expect(parsed.reagents[6].hazards).toEqual([]);
    expect(parsed.reagents[7]).toEqual({ name: '氯化钠', categories: [], hazards: [] });
    expect(parsed.conditions[0]).toEqual({ type: 'reflux', description: '回流加热', temperatureC: 150, duration: '2' });
    expect(parsed.conditions[1]).toEqual({ type: 'other', description: '常温静置' });
    expect(parsed.initialRisk).toBe('high');
    expect(parsed.riskReasons).toEqual(['含六价铬、汞及强酸体系', '高温回流存在飞溅风险']);
    expect(parsed.next_action).toBe('GENERATE');
    expect(parsed.informationComplete).toBe(true);
    expect(parsed.missing_questions).toEqual([]);
  });

  it('normalizes string options in CLARIFY questions and string list fields in SafetyDraft and AiAuditResult', () => {
    const clarify = validateParseResult(JSON.stringify({
      experimentSummary: '待补充实验',
      reagents: [{ name: '硝酸', categories: 'strong_acid', hazards: '强腐蚀' }],
      conditions: [],
      initialRisk: 'medium',
      riskReasons: '酸消解风险',
      next_action: 'CLARIFY',
      missing_questions: [{
        id: 'q1',
        prompt: '是否使用氢氟酸？',
        control: 'radio',
        options: ['使用氢氟酸', '不使用', '不确定'],
        required: null,
        allowSupplement: 'true',
      }],
    }));
    expect(clarify.missing_questions[0].control).toBe('single');
    expect(clarify.missing_questions[0].options).toEqual([
      { value: '使用氢氟酸', label: '使用氢氟酸' },
      { value: '不使用', label: '不使用' },
      { value: '不确定', label: '不确定' },
    ]);

    const draft = validateSafetyDraft(JSON.stringify({
      draft: {
        riskLevel: 'HIGH',
        riskRationale: '含强酸与有机溶剂',
        compatibilityWarnings: [{
          id: 'c1',
          severity: 'high',
          reagents: '高锰酸钾、丙酮',
          hazard: '剧烈放热起火',
          reaction: '强氧化反应',
          prevention: '严禁混放',
        }],
        ppe: {
          requiredPpe: [{ item: '护目镜', specification: '防飞溅', reason: '防溅射' }],
          ventilation: '通风橱内操作',
          additionalControls: '二次围堰',
        },
        sop: [{ order: '1', title: '准备', actions: '检查通风橱\n准备废液桶', safetyNotes: '勿单独实验' }],
        emergencyProcedures: [{ scenario: '泼溅', immediateActions: '大量清水冲洗 15 分钟' }],
        wasteStreams: [{
          id: 'w_org',
          category: 'nonhalogenated_organic',
          bucketLabel: '非卤有机废液',
          mainComponents: '正己烷、丙酮',
          hazardTags: 'non_halogenated_organic',
          forbiddenItems: '含卤有机废液、强氧化剂',
          containerSpec: '防静电 HDPE 桶',
          storageNotes: '远离火源',
        }],
        reagentDisposition: [{
          reagentName: '正己烷',
          destination: 'waste_stream',
          wasteStreamId: 'w_org',
          note: '全部收集',
        }],
        checklist: '确认通风橱开启\n确认灭火器就位',
      },
    }));
    expect(draft.compatibilityWarnings[0].reagents).toEqual(['高锰酸钾', '丙酮']);
    expect(draft.wasteStreams[0].category).toBe('non_halogenated_organic');
    expect(draft.wasteStreams[0].hazardTags).toEqual(['nonhalogenated_organic']);
    expect(draft.wasteStreams[0].mainComponents).toEqual(['正己烷', '丙酮']);
    expect(draft.sop[0].actions).toEqual(['检查通风橱', '准备废液桶']);
    expect(draft.checklist).toEqual(['确认通风橱开启', '确认灭火器就位']);

    expect(validateAiAuditResult('{"passed":false,"issues":"含汞废液不能进普通强酸桶"}')).toEqual({
      passed: false,
      issues: ['含汞废液不能进普通强酸桶'],
    });
    expect(() => validateAiAuditResult('{"passed":false,"issues":"   "}')).toThrow();
  });
});

describe('llm client cancellation', () => {
  it('rejects with a non-retryable error when the external signal aborts', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const engine = new LlmEngine({ baseUrl: 'https://x/v1/chat/completions', apiKey: 'k', model: 'm' }, { fetchImpl: fetchImpl as typeof fetch, signal: controller.signal });
    const pending = engine.audit(createSession({ name: 'n', procedure: 'p', reagentListText: 'r' }), makeDraft());
    controller.abort();
    await expect(pending).rejects.toMatchObject({ retryable: false });
    await expect(pending).rejects.toBeInstanceOf(LlmRequestError);
  });
});

describe('markdown export', () => {
  it('includes unresolved issues when manual review is required', () => {
    const session = createSession({ name: 'n', procedure: 'p', reagentListText: 'a\r\nb' });
    const md = buildMarkdown({
      ...session,
      draft: makeDraft(),
      audit: {
        retryCount: 2, requiresManualReview: true,
        history: [{ round: 1, draftAttempt: 3, checkedAt: '', local: { passed: false, issues: [] }, ai: { passed: false, issues: ['x'] }, passed: false, issues: ['[AI] 未解决'], requiresManualReview: true }],
      },
    });
    expect(md).toContain('待人工复核问题');
    expect(md).toContain('[AI] 未解决');
    expect(md).toContain('含重金属废液');
    expect(md).toContain('## 试剂去向');
    expect(md).not.toContain('\r');
  });
});
