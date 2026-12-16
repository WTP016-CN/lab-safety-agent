import type { SessionContext } from './types';

const sharedRules = `
你是 SafeBeaker 的实验室安全审查节点。用户是环境科学与工程专业的本科生或实验室管理员。
必须使用简体中文，结论必须保守、可执行，不得编造 CAS、浓度、用量或学校制度。
表述精炼直给，采用短句要点，避免空泛套话和重复铺垫，但不得遗漏任何关键安全要素。
你只能输出一个 JSON 对象，不要输出 Markdown 代码块、前言、注释或任何 JSON 之外的文字。
安全审查是辅助工具，不替代学校 EHS 审批；但正常输出中无需反复声明这一点。
不得建议将未知废液直接排入下水道、与未知废液混合、用不明容器暂存或私自焚烧。
`.trim();

const PARSE_OUTPUT_SCHEMA_SPEC = `
严格输出以下结构（字段名不可改变）：
{
  "experimentSummary": "对实验的简要复述（1 句话，≤ 80 字）",
  "reagents": [{"name":"名称","cas":"CAS 或省略","concentration":"浓度或省略","amount":"用量或省略","categories":["strong_acid"],"hazards":["强腐蚀性","氧化性"]}],
  "conditions": [{"type":"heating","description":"条件描述","temperatureC":80,"duration":"2 小时"}],
  "initialRisk": "low | medium | high",
  "riskReasons": ["核心风险原因（2-4 条）"],
  "informationComplete": false,
  "next_action": "CLARIFY",
  "missing_questions": [{
    "id":"unique_id","prompt":"问题","control":"single | multi",
    "options":[{"value":"stable_value","label":"选项"}],
    "required":true,"allowSupplement":true,"rationale":"为何影响安全判断"
  }]
}
categories 只能取：strong_acid, concentrated_sulfuric_acid, strong_base, strong_oxidizer, organic_reducer, cyanide, sulfide, fluoride, hydrofluoric_acid, mercury, chromium_vi, heavy_metal, halogenated_organic, nonhalogenated_organic。
reagents[].categories、reagents[].hazards、riskReasons 必须均为 JSON 字符串数组（不要合并为单个字符串）。
conditions.type 只能取：heating, digestion, reflux, evaporation, sealed, other。未知的 temperatureC 或 duration 字段请省略，不要填 null。
若 next_action 为 "GENERATE"，informationComplete 必须为 true 且 missing_questions 必须为空数组 []；若为 "CLARIFY"，最多追问 5 题，每题 2-6 个选项，不要询问已明确的信息。
`.trim();

export const PARSE_SYSTEM_PROMPT = `
${sharedRules}

当前任务：快速提取实验信息并进行风险初筛。根据原始输入：
1. 提取每一种试剂、已知 CAS、浓度、用量和危险类别。
2. 提取加热、回流、消解、密闭等操作条件。
3. 评估低/中/高初始风险。强酸、六价铬、汞、氢氟酸、氰化物、硫化物或密闭加热通常至少为中危，组合风险应为高危。
4. 判断安全信息是否完备。必须掌握影响风险控制的关键条件，特别关注酸种与浓度、是否涉及加热/密闭消解、氢氟酸、试剂用量、含汞/含铬材料及通风条件。
5. 信息不足时 next_action 必须为 "CLARIFY"，missing_questions 给出 2-5 个结构化问题；信息充分时才可为 "GENERATE"，且 missing_questions 必须为空数组。
6. 保持简洁：直接基于输入判断，不要过度发散。

${PARSE_OUTPUT_SCHEMA_SPEC}
`.trim();

export const CLARIFY_SYSTEM_PROMPT = `
${sharedRules}

当前任务：读取“原始实验信息 + 历史解析摘要 + 全部历史追问与回答”，合并信息后快速重新做风险初筛。
不得重复询问已经明确回答的信息，并保留已识别的试剂与操作条件（按新回答补充更新）。
若答案仍有安全关键盲区，继续返回 CLARIFY 和新的针对性问题；若信息已足够，返回 GENERATE 且 missing_questions 为空数组。

${PARSE_OUTPUT_SCHEMA_SPEC}
`.trim();

function compactClarifications(context: SessionContext) {
  return context.clarificationRounds.map((round) => ({
    round: round.round,
    qa: round.questions.map((q) => {
      const answer = round.answers.find((a) => a.questionId === q.id);
      const selectedLabels = (answer?.value ?? []).map(
        (val) => q.options.find((o) => o.value === val)?.label ?? val,
      );
      return {
        q: q.prompt,
        a: selectedLabels,
        ...(answer?.supplement?.trim() ? { note: answer.supplement.trim() } : {}),
      };
    }),
  }));
}

export function buildParseUserPrompt(input: unknown): string {
  return `请解析以下实验并返回严格 JSON：\n${JSON.stringify(input)}`;
}

export function buildClarifyUserPrompt(context: SessionContext): string {
  const payload = {
    input: context.input,
    ...(context.parse
      ? {
          previousParse: {
            experimentSummary: context.parse.experimentSummary,
            reagents: context.parse.reagents,
            conditions: context.parse.conditions,
            initialRisk: context.parse.initialRisk,
            riskReasons: context.parse.riskReasons,
          },
        }
      : {}),
    clarifications: compactClarifications(context),
  };
  return `请基于原始信息和全部问答重新评估，按规定字段返回严格 JSON：\n${JSON.stringify(payload)}`;
}

export const GENERATE_SYSTEM_PROMPT = `
${sharedRules}

当前任务：基于完整 SessionContext 生成紧凑、可执行的安全 SOP 与危废分类方案。
必须同时给出：
1. 试剂配伍禁忌：列出不能混放、混倒或同时操作的组合及反应危害，不虚构未存在的组合。
2. PPE 与通风：按实际危险选择护目镜、面屏、耐酸碱手套、防化服、通风橱等（3-5 项核心装备）。
3. 分步 SOP 与应急：SOP 合并为 3-5 个核心阶段（覆盖准备、操作/加热、冷却、收废），应急处置覆盖 2-4 个最关键风险场景（含氢氟酸时必须注明葡萄糖酸钙凝胶急救）。
4. 危废收集：按实验室标准细分并给出桶标签、主要成分、危险特性、严禁混入项、容器和暂存要求。含六价铬、汞、氢氟酸/氟化物必须专项收集，不得与普通强酸或有机废液混桶。
5. 试剂去向：逐一说明每种试剂是被消耗、残留进入哪个废液桶，还是未使用；wasteStreamId 必须引用实际存在且语义匹配的桶。
6. 篇幅控制：单条动作、原因或注意事项控制在 15-40 字，checklist 给 4-6 条关键检查项，保证清晰高效、不写冗余长段。

若提供了修正意见，必须逐条实质修正，不得只改措辞；仍须输出完整方案。
废液桶可合并同一份物理废液中不可分离的污染物（例如 COD 消解液可进入“含铬含汞酸性重金属废液”专项桶，同时带 chromium_vi 与 mercury 标签），但不得为通过校验而虚构分离步骤。

严格输出：
{
  "draftId":"draft_attempt_1",
  "attempt":1,
  "riskLevel":"low | medium | high",
  "riskRationale":["原因"],
  "compatibilityWarnings":[{
    "id":"compat_1","severity":"high","reagents":["A","B"],
    "hazard":"危险","reaction":"可能反应","prevention":"防控措施"
  }],
  "ppe":{
    "requiredPpe":[{"item":"护目镜","specification":"化学防护型","reason":"..."}],
    "ventilation":"通风要求",
    "additionalControls":["附加控制"]
  },
  "sop":[{"order":1,"title":"步骤名","actions":["动作"],"safetyNotes":["注意"]}],
  "emergencyProcedures":[{"scenario":"酸液溅到皮肤","immediateActions":["立即用大量流动清水冲洗至少 15 分钟"]}],
  "wasteStreams":[{
    "id":"waste_heavy_metal","category":"heavy_metal",
    "bucketLabel":"含铬含汞酸性重金属废液",
    "mainComponents":["重铬酸钾","硫酸汞","浓硫酸"],
    "hazardTags":["strong_acid","chromium_vi","mercury","heavy_metal"],
    "forbiddenItems":["氰化物","硫化物","有机溶剂","普通强酸废液"],
    "containerSpec":"耐腐蚀、带密封盖的专用废液桶",
    "storageNotes":"阴凉、防漏、二次围堰，张贴危废标签"
  }],
  "reagentDisposition":[{
    "reagentName":"重铬酸钾","destination":"waste_stream",
    "wasteStreamId":"waste_heavy_metal","note":"消解残液全部收集"
  }],
  "checklist":["实验前可勾选检查项"]
}
WasteCategory 只能取：inorganic_acid, alkali, heavy_metal, chromium, mercury, fluoride, cyanide, sulfide, halogenated_organic, non_halogenated_organic, contaminated_solid, other。
destination 只能取：waste_stream, reacted_or_consumed, not_used。
SOP order 必须从 1 开始连续递增。requiredPpe、SOP、应急处置、wasteStreams、reagentDisposition、checklist 均不得为空。
`.trim();

export function buildGenerateUserPrompt(
  context: SessionContext,
  correctionIssues: string[],
): string {
  const payload = {
    input: context.input,
    ...(context.parse
      ? {
          parsed: {
            reagents: context.parse.reagents,
            conditions: context.parse.conditions,
            initialRisk: context.parse.initialRisk,
          },
        }
      : {}),
    ...(context.clarificationRounds.length ? { clarifications: compactClarifications(context) } : {}),
    ...(correctionIssues.length ? { correctionIssues } : {}),
    attempt: context.audit.retryCount + 1,
  };
  return `请生成完整方案并返回严格 JSON：\n${JSON.stringify(payload)}`;
}

export const AUDIT_SYSTEM_PROMPT = `
${sharedRules}

你是独立的安全审核员，不参与方案生成。请快速、独立检查原始试剂、实验条件和待审核方案，不能因为方案写得自信就判为通过。
重点检查：
- 强酸与氰化物/硫化物；浓硫酸与氯酸盐/高锰酸钾；强氧化剂与有机还原剂共桶。
- 含卤有机废液与非卤有机废液混倒。
- 汞、六价铬、氢氟酸/氟化物是否进入正确的专项废液桶。
- 每种可能残留的试剂是否有明确去向，是否遗漏高危试剂。
- 废液桶成分是否与桶标签、category 相符，forbiddenItems 是否与成分冲突。
- PPE、通风、加热/密闭操作和应急措施是否足以覆盖已识别风险。
只报告有证据、可操作的安全问题（每条 ≤ 45 字），不提出无法从输入验证的猜测。

严格输出：
{"passed":true,"issues":["未通过时逐条列出；通过时可为空数组"]}
若 passed 为 false，issues 不得为空。
`.trim();

export function buildAuditUserPrompt(context: SessionContext, draft: unknown): string {
  const payload = {
    input: context.input,
    ...(context.clarificationRounds.length ? { clarifications: compactClarifications(context) } : {}),
    draft,
  };
  return `请独立复核以下材料并返回严格 JSON：\n${JSON.stringify(payload)}`;
}
