import type { PDFPageProxy } from 'pdfjs-dist';
import type { ExperimentInput, ModelSettings } from '../agent/types';
import {
  LlmRequestError,
  isValidChatCompletionsUrl,
  requestChatCompletionText,
} from '../agent/llmClient';
import { cleanJsonText } from '../agent/schemas';

export type PdfExtractMode = 'text' | 'vision' | 'mixed';

export interface PdfExtractResult {
  title: string;
  procedure: string;
  reagentListText: string;
  pageCount: number;
  visionPageCount: number;
  mode: PdfExtractMode;
  aiStructured?: boolean;
  /** Non-fatal problem (e.g. some scanned pages could not be recognised). */
  warning?: string;
}

export interface PdfExtractOptions {
  settings: ModelSettings;
  onProgress?: (message: string) => void;
  timeoutMs?: number;
  useAi?: boolean;
  fetchImpl?: typeof fetch;
}

interface VisionSections {
  title: string;
  procedure: string;
  reagentListText: string;
}

const MAX_VISION_PAGES = 6;
const VISION_RENDER_SCALE = 1.5;
const EMPTY_PAGE_TEXT = 20;
const DEFAULT_VISION_TIMEOUT_MS = 90_000;
const DEFAULT_TEXT_STRUCTURE_TIMEOUT_MS = 60_000;
const MAX_STRUCTURE_INPUT_CHARS = 28_000;

const VISION_PROMPT = `你是环境科学实验安全助手，正在阅读实验教材或指导书 PDF 的页面图片。请准确识别图片中的中文文字、化学式、浓度、用量、温度与时间等操作条件，并按语义划分为实验名称、实验步骤和拟用试剂三部分。
不要编造图片中没有的试剂、CAS、浓度或操作条件，也不要做总结缩略。
只返回一个 JSON 对象，不要使用 Markdown 代码块，也不要输出任何解释：
{
  "title": "实验名称（可去掉多余的“实验三”等序号前缀）；无法确定时为空字符串",
  "procedure": "完整的实验操作步骤、消解/加热/回流/通风等关键操作条件与注意事项（排除目录、长篇理论原理、课后思考题和纯试剂清单）",
  "reagents": "拟用化学试剂清单，每行一种，尽量保留原文中的浓度、用量与 CAS（包括步骤中提及但未单列出的试剂；排除烧杯、移液管、分光光度计等纯玻璃仪器或设备）；无法确定时为空字符串"
}`;

const TEXT_STRUCTURE_SYSTEM_PROMPT = `你是环境科学实验安全助手，擅长从实验教材、实验指导书或实验讲义提取结构化实验信息。
给定一段从 PDF 提取的原始文字（可能混有目录、页眉页脚、实验目的、原理、仪器清单、操作步骤、数据处理、思考题等），请你精准识别并拆分出三项内容：
1. "title"：该实验的名称（若包含“实验一”“3.2”等编号前缀，保留核心实验名称；实在无法确定时为空字符串）。
2. "procedure"：具体的实验操作步骤、操作顺序、温度/时间/加热/回流/消解/通风/废液处置等关键工艺与安全条件。请保留原文关键操作细节，剔除无关的目录、大段原理推导、数据处理公式和课后思考题。
3. "reagents"：实验拟用到的化学试剂清单，每行一种，尽量保留原文提及的浓度、配比、用量与 CAS 号；如果试剂在操作步骤中提到但原文没有单独列表，也请提取出来。请剔除纯粹的玻璃器皿和仪器设备（如锥形瓶、移液管、消解仪、分光光度计等）。

严禁编造原文中不存在的试剂、CAS、浓度或实验步骤。
只返回一个合法 JSON 对象，不要输出 Markdown 代码块、思考过程或额外解释：
{
  "title": "实验名称",
  "procedure": "实验步骤文本",
  "reagents": "试剂1（浓度/用量）\n试剂2（浓度/用量）"
}`;

export class PdfImportError extends Error {
  readonly detail?: string;

  constructor(message: string, detail?: string) {
    super(message);
    this.name = 'PdfImportError';
    this.detail = detail;
  }
}

export async function extractPdfContent(
  file: File,
  options: PdfExtractOptions,
): Promise<PdfExtractResult> {
  const { settings, onProgress, fetchImpl } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_VISION_TIMEOUT_MS;
  const canCallAi =
    options.useAi !== false &&
    isValidChatCompletionsUrl(settings.baseUrl) &&
    Boolean(settings.apiKey.trim()) &&
    Boolean(settings.model.trim());

  onProgress?.('正在读取 PDF 文本层…');

  try {
    const pdfjs = await loadPdfJs();
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(await file.arrayBuffer()),
    });

    try {
      const pdf = await loadingTask.promise;
      const pageTexts: string[] = [];

      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        onProgress?.(`正在读取文本层（第 ${pageNumber}/${pdf.numPages} 页）…`);
        const page = await pdf.getPage(pageNumber);
        try {
          const content = await page.getTextContent();
          pageTexts.push(textFromItems(content.items));
        } catch {
          pageTexts.push('');
        } finally {
          page.cleanup();
        }
      }

      const fullText = pageTexts.filter(Boolean).join('\n\n').trim();
      const scanned = pageTexts.every((text) => text.length < EMPTY_PAGE_TEXT);
      const visionPageNumbers = scanned
        ? Array.from(
            { length: Math.min(pdf.numPages, MAX_VISION_PAGES) },
            (_, index) => index + 1,
          )
        : pageTexts
            .map((text, index) => ({ page: index + 1, text }))
            .filter(({ text }) => text.length < EMPTY_PAGE_TEXT)
            .slice(0, MAX_VISION_PAGES)
            .map(({ page }) => page);

      if (scanned) {
        if (!canCallAi) {
          throw new PdfImportError(
            '该 PDF 为扫描件（无可用文本层），需要调用支持视觉输入的 AI 模型识别。请关闭「离线演示」并在「模型设置」中配置完整的 API 地址、API Key 并选择支持视觉的模型。',
          );
        }

        const images = await renderVisionPages(pdf, visionPageNumbers, onProgress);
        onProgress?.('正在调用视觉模型识别并智能划分实验内容…');
        const visionSections = parseStructuredSections(
          await requestVisionText(settings, images, timeoutMs, fetchImpl),
        );
        return {
          ...visionSections,
          pageCount: pdf.numPages,
          visionPageCount: visionPageNumbers.length,
          mode: 'vision',
          aiStructured: true,
        };
      }

      let visionSections: VisionSections | null = null;
      let visionWarning: string | undefined;
      if (visionPageNumbers.length > 0) {
        if (canCallAi) {
          try {
            const images = await renderVisionPages(pdf, visionPageNumbers, onProgress);
            onProgress?.('正在调用视觉模型识别补充扫描页…');
            visionSections = parseStructuredSections(
              await requestVisionText(settings, images, timeoutMs, fetchImpl),
            );
          } catch (error) {
            // Mixed PDFs keep their text layer even when vision fails on scanned pages.
            visionWarning = error instanceof Error ? error.message : String(error);
          }
        } else {
          visionWarning = `检测到 ${visionPageNumbers.length} 页扫描页未识别；关闭「离线演示」并配置支持视觉的 AI 模型后可一并提取`;
        }
      }

      const localSections = splitExperimentText(fullText);
      const localMerged: VisionSections = visionSections
        ? {
            title: localSections.title || visionSections.title,
            procedure: appendBlock(localSections.procedure, visionSections.procedure),
            reagentListText: appendBlock(
              localSections.reagentListText,
              visionSections.reagentListText,
            ),
          }
        : localSections;

      if (!canCallAi) {
        return {
          ...localMerged,
          pageCount: pdf.numPages,
          visionPageCount: 0,
          mode: 'text',
          aiStructured: false,
          ...(visionWarning ? { warning: visionWarning } : {}),
        };
      }

      const combinedRawText = visionSections
        ? appendBlock(fullText, formatSectionsForPrompt(visionSections))
        : fullText;

      let aiSections: VisionSections | null = null;
      let structureWarning: string | undefined;
      try {
        onProgress?.('正在使用 AI 智能识别实验名称、实验步骤与试剂清单…');
        aiSections = await structureExperimentTextWithAi(combinedRawText, settings, {
          timeoutMs: Math.min(timeoutMs, DEFAULT_TEXT_STRUCTURE_TIMEOUT_MS),
          fetchImpl,
        });
      } catch (error) {
        structureWarning = `AI 智能分段失败，已回退至本地分段（${
          error instanceof Error ? error.message : String(error)
        }）`;
      }

      const combinedWarning = [
        visionWarning ? `${visionPageNumbers.length} 页扫描页未能识别：${visionWarning}` : '',
        structureWarning ?? '',
      ]
        .filter(Boolean)
        .join('；');

      if (!aiSections) {
        return {
          ...localMerged,
          pageCount: pdf.numPages,
          visionPageCount: visionSections ? visionPageNumbers.length : 0,
          mode: visionSections ? 'mixed' : 'text',
          aiStructured: false,
          ...(combinedWarning ? { warning: combinedWarning } : {}),
        };
      }

      return {
        title: aiSections.title || localMerged.title,
        procedure: aiSections.procedure || localMerged.procedure,
        reagentListText: aiSections.reagentListText || localMerged.reagentListText,
        pageCount: pdf.numPages,
        visionPageCount: visionSections ? visionPageNumbers.length : 0,
        mode: visionSections ? 'mixed' : 'text',
        aiStructured: true,
        ...(combinedWarning ? { warning: combinedWarning } : {}),
      };
    } finally {
      await loadingTask.destroy().catch(() => undefined);
    }
  } catch (error) {
    throw toPdfImportError(error);
  }
}

export async function structureExperimentTextWithAi(
  rawText: string,
  settings: ModelSettings,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<VisionSections> {
  const normalizedInput = normalizeText(rawText);
  if (!normalizedInput) {
    return { title: '', procedure: '', reagentListText: '' };
  }

  const clipped =
    normalizedInput.length > MAX_STRUCTURE_INPUT_CHARS
      ? `${normalizedInput.slice(0, MAX_STRUCTURE_INPUT_CHARS)}\n\n[原文过长，已截取前 ${MAX_STRUCTURE_INPUT_CHARS} 字符]`
      : normalizedInput;

  try {
    const content = await requestChatCompletionText(
      settings,
      [
        { role: 'system', content: TEXT_STRUCTURE_SYSTEM_PROMPT },
        {
          role: 'user',
          content: `请从以下实验教材/讲义文本中提取实验名称、实验步骤和拟用试剂清单：\n\n${clipped}`,
        },
      ],
      {
        timeoutMs: options.timeoutMs ?? DEFAULT_TEXT_STRUCTURE_TIMEOUT_MS,
        fetchImpl: options.fetchImpl,
      },
    );
    return parseStructuredSections(content, normalizedInput);
  } catch (error) {
    if (error instanceof PdfImportError) throw error;
    if (error instanceof LlmRequestError) {
      throw new PdfImportError(error.message, error.detail);
    }
    throw new PdfImportError(
      'AI 智能解析 PDF 内容失败，请重试。',
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function applyPdfExtraction(
  input: ExperimentInput,
  result: PdfExtractResult,
): ExperimentInput {
  return {
    name: input.name.trim() ? input.name : result.title.trim().slice(0, 120),
    procedure: appendBlock(input.procedure, result.procedure),
    reagentListText: result.reagentListText.trim()
      ? appendBlock(input.reagentListText, result.reagentListText)
      : input.reagentListText,
  };
}

export function splitExperimentText(text: string): VisionSections {
  const normalized = normalizeText(text);
  const lines = normalized.split('\n');
  const headings: Array<{ index: number; type: 'procedure' | 'reagents' | 'other'; rest: string }> = [];

  lines.forEach((line, index) => {
    const heading = matchHeading(line);
    if (heading) headings.push({ ...heading, index });
  });

  const hasProcedure = headings.some((heading) => heading.type === 'procedure');
  const hasReagents = headings.some((heading) => heading.type === 'reagents');
  if (!hasProcedure || !hasReagents) {
    return {
      title: detectTitle(lines),
      procedure: normalized,
      reagentListText: '',
    };
  }

  const sectionText = (type: 'procedure' | 'reagents'): string => {
    const blocks: string[] = [];
    for (let index = 0; index < headings.length; index += 1) {
      const heading = headings[index];
      if (heading.type !== type) continue;
      const next = headings.find((candidate) => candidate.index > heading.index);
      const rawBody = [
        heading.rest,
        ...lines.slice(heading.index + 1, next ? next.index : lines.length),
      ]
        .join('\n')
        .trim();
      if (!rawBody) continue;
      const body = type === 'reagents' ? stripInstrumentSubblock(rawBody) : rawBody;
      if (body) blocks.push(body);
    }
    return blocks.join('\n\n').trim();
  };

  const procedure = sectionText('procedure');
  const reagentListText = sectionText('reagents');
  if (!procedure || !reagentListText) {
    return {
      title: detectTitle(lines),
      procedure: normalized,
      reagentListText: '',
    };
  }

  return { title: detectTitle(lines), procedure, reagentListText };
}

async function renderVisionPages(
  pdf: { getPage: (pageNumber: number) => Promise<PDFPageProxy> },
  pageNumbers: number[],
  onProgress?: (message: string) => void,
): Promise<string[]> {
  const images: string[] = [];
  for (let index = 0; index < pageNumbers.length; index += 1) {
    onProgress?.(`正在渲染关键页面（${index + 1}/${pageNumbers.length}）…`);
    const page = await pdf.getPage(pageNumbers[index]);
    try {
      images.push(await renderPageToImage(page));
    } finally {
      page.cleanup();
    }
  }
  return images;
}

async function loadPdfJs() {
  const pdfjs = await import('pdfjs-dist');
  const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  return pdfjs;
}

async function renderPageToImage(page: PDFPageProxy): Promise<string> {
  const viewport = page.getViewport({ scale: VISION_RENDER_SCALE });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));

  try {
    await page.render({ canvas, viewport, background: '#ffffff' }).promise;
    return canvas.toDataURL('image/jpeg', 0.86);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function requestVisionText(
  settings: ModelSettings,
  images: string[],
  timeoutMs: number,
  fetchImpl?: typeof fetch,
): Promise<string> {
  try {
    return await requestChatCompletionText(
      settings,
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: VISION_PROMPT },
            ...images.map((url) => ({
              type: 'image_url' as const,
              image_url: { url },
            })),
          ],
        },
      ],
      {
        timeoutMs,
        fetchImpl: fetchImpl ?? (typeof window !== 'undefined' ? window.fetch.bind(window) : undefined),
      },
    );
  } catch (error) {
    if (error instanceof PdfImportError) throw error;
    if (error instanceof LlmRequestError) {
      throw new PdfImportError(error.message, error.detail);
    }
    throw new PdfImportError(
      '视觉模型调用失败，请重试。',
      error instanceof Error ? error.message : String(error),
    );
  }
}

function formatSectionsForPrompt(sections: VisionSections): string {
  return [
    sections.title ? `实验名称：${sections.title}` : '',
    sections.reagentListText ? `拟用试剂：\n${sections.reagentListText}` : '',
    sections.procedure ? `实验步骤：\n${sections.procedure}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

function parseStructuredSections(content: string, fallbackSource?: string): VisionSections {
  const data = extractJsonObject(content);
  if (!data) return splitExperimentText(content);

  const title =
    asText(data.title) ||
    asText(data.name) ||
    asText(data.experimentName) ||
    asText(data.experiment_name);
  const procedure =
    asText(data.procedure) ||
    asText(data.steps) ||
    asText(data.experimentSteps) ||
    asText(data.experiment_steps) ||
    asText(data.operations);
  const reagentListText =
    asText(data.reagents) ||
    asText(data.reagentListText) ||
    asText(data.reagent_list) ||
    asText(data.reagentList) ||
    asText(data.chemicals);

  if (!procedure && !reagentListText) {
    const fallback =
      asText(data.fullText) || asText(data.text) || asText(data.content) || fallbackSource || '';
    if (!fallback) {
      throw new PdfImportError(
        '模型未返回可用的实验文字，请重试或更换模型。',
      );
    }
    const split = splitExperimentText(fallback);
    return {
      title: title || split.title,
      procedure: split.procedure,
      reagentListText: split.reagentListText,
    };
  }

  if (!reagentListText && procedure) {
    const secondary = splitExperimentText(procedure);
    if (secondary.reagentListText) {
      return {
        title: title || secondary.title,
        procedure: secondary.procedure,
        reagentListText: secondary.reagentListText,
      };
    }
  }

  return { title, procedure, reagentListText };
}

function extractJsonObject(value: string): Record<string, unknown> | null {
  const cleaned = cleanJsonText(value);
  if (!cleaned.startsWith('{')) return null;

  try {
    const parsed: unknown = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function asText(value: unknown): string {
  if (typeof value === 'string') return normalizeText(value);
  if (!Array.isArray(value)) return '';
  return normalizeText(
    value
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const record = item as Record<string, unknown>;
          if (typeof record.name === 'string') {
            const details = [record.concentration, record.amount, record.dosage, record.cas ? `CAS ${record.cas}` : '']
              .filter((part): part is string => typeof part === 'string' && Boolean(part.trim()));
            return details.length > 0 ? `${record.name}（${details.join('，')}）` : record.name;
          }
          const ordered = [record.order, record.step, record.title, record.description, record.action, record.text]
            .filter((part) => typeof part === 'string' || typeof part === 'number')
            .map((part) => String(part).trim())
            .filter(Boolean);
          if (ordered.length > 0) return ordered.join(' ');

          return Object.values(record)
            .filter((part): part is string => typeof part === 'string')
            .join(' ');
        }
        return '';
      })
      .filter(Boolean)
      .join('\n'),
  );
}

function textFromItems(items: ReadonlyArray<unknown>): string {
  let text = '';
  for (const item of items) {
    if (!item || typeof item !== 'object' || !('str' in item)) continue;
    const textItem = item as { str?: unknown; hasEOL?: boolean };
    if (typeof textItem.str !== 'string') continue;
    text += textItem.str;
    if (textItem.hasEOL) text += '\n';
    else if (textItem.str && !/\s$/.test(textItem.str)) text += ' ';
  }
  return normalizeText(text);
}

function normalizeText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/([\u3400-\u9fff])[ \t]+(?=[\u3400-\u9fff])/g, '$1')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const HEADING_PREFIX =
  '(?:[一二三四五六七八九十百]+[、.．\\s]|（[一二三四五六七八九十\\d]+）|\\(\\d+\\)|\\d+(?:\\.\\d+)*[、.．\\s])?';

function matchHeading(
  line: string,
): { type: 'procedure' | 'reagents' | 'other'; rest: string } | null {
  const rules: Array<{
    type: 'procedure' | 'reagents' | 'other';
    pattern: RegExp;
  }> = [
    {
      type: 'procedure',
      pattern: new RegExp(
        `^\\s*${HEADING_PREFIX}\\s*(?:实验|测定|分析|操作|具体)?(?:操作)?(?:步骤|流程|方法|过程|内容)\\s*[:：]?\\s*(.*)$`,
      ),
    },
    {
      type: 'reagents',
      pattern: new RegExp(
        `^\\s*${HEADING_PREFIX}\\s*(?:(?:实验)?(?:主要|所需|拟用)?(?:试剂|药品)(?:清单|列表|配制|及用量)?(?:[与及和](?:仪器|设备))?|(?:仪器|设备)[与及和](?:主要|所需)?(?:试剂|药品))\\s*[:：]?\\s*(.*)$`,
      ),
    },
    {
      type: 'other',
      pattern: new RegExp(
        `^\\s*${HEADING_PREFIX}\\s*(?:实验目的|实验原理|仪器(?:[与及和]设备)?|设备|注意事项|安全(?:注意|提示|要求)|数据处理|结果(?:[与及和])?讨论|思考题|参考文献)\\s*[:：]?\\s*(.*)$`,
      ),
    },
  ];

  for (const rule of rules) {
    const match = line.match(rule.pattern);
    if (match) return { type: rule.type, rest: (match[1] ?? '').trim() };
  }
  return null;
}

function stripInstrumentSubblock(body: string): string {
  const lines = body.split('\n');
  let mode: 'neutral' | 'instrument' | 'reagent' = 'neutral';
  const reagentLines: string[] = [];
  let sawExplicitSubheading = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const instMatch = trimmed.match(/^(?:\d+[、.．)]|[（(]?\d+[)）])?\s*(?:主要)?(?:仪器|设备)\s*[:：]?\s*(.*)$/);
    const reagMatch = trimmed.match(/^(?:\d+[、.．)]|[（(]?\d+[)）])?\s*(?:主要|所需)?(?:试剂|药品)(?:及配制)?\s*[:：]?\s*(.*)$/);

    if (instMatch && !reagMatch) {
      sawExplicitSubheading = true;
      mode = 'instrument';
      continue;
    }
    if (reagMatch) {
      sawExplicitSubheading = true;
      mode = 'reagent';
      if (reagMatch[1].trim()) reagentLines.push(reagMatch[1].trim());
      continue;
    }
    if (mode !== 'instrument' && trimmed) {
      reagentLines.push(trimmed);
    }
  }

  if (sawExplicitSubheading && reagentLines.length > 0) {
    return reagentLines.join('\n').trim();
  }
  return body;
}

function detectTitle(lines: string[]): string {
  const candidates = lines.map((line) => line.trim()).filter(Boolean);
  const isHeading = (line: string) => Boolean(matchHeading(line));
  const isGeneric = (line: string) =>
    /^(?:实验报告|实验指导|实验讲义|实验方案|目\s*录)$/.test(line);
  const named = candidates.find(
    (line) =>
      !isHeading(line) &&
      !isGeneric(line) &&
      line.length >= 4 &&
      line.length <= 80 &&
      /(实验|测定|分析|制备|合成|探究|检测|监测|处理)/.test(line),
  );
  const first = candidates.find(
    (line) => !isHeading(line) && !isGeneric(line) && line.length >= 2 && line.length <= 80,
  );
  return (named ?? first ?? '')
    .replace(/^(?:实验名称|实验题目|题目)\s*[:：]\s*/, '')
    .replace(/^(?:\d+|[一二三四五六七八九十]+)[、.．]\s*/, '')
    .slice(0, 80)
    .trim();
}

function appendBlock(base: string, addition: string): string {
  const text = addition.trim();
  if (!text) return base;
  if (!base.trim()) return text;
  if (base.includes(text)) return base;
  return `${base.trimEnd()}\n\n${text}`;
}

function toPdfImportError(error: unknown): PdfImportError {
  if (error instanceof PdfImportError) return error;
  const name = error instanceof Error ? error.name : '';
  const detail =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : undefined;
  if (name === 'PasswordException' || /password/i.test(detail ?? '')) {
    return new PdfImportError('该 PDF 已加密，无法读取。请移除密码后重试。', detail);
  }
  if (name === 'InvalidPDFException') {
    return new PdfImportError('文件不是有效的 PDF，或文件已损坏。', detail);
  }
  return new PdfImportError('PDF 读取失败，请重试或更换文件。', detail);
}
