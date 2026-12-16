import type {
  AgentEngine,
  AiAuditResult,
  ExperimentInput,
  LlmStreamProgress,
  ModelSettings,
  ParseResult,
  SafetyDraft,
  SessionContext,
} from './types';
import {
  AgentOutputError,
  validateAiAuditResult,
  validateParseResult,
  validateSafetyDraft,
} from './schemas';
import {
  AUDIT_SYSTEM_PROMPT,
  CLARIFY_SYSTEM_PROMPT,
  GENERATE_SYSTEM_PROMPT,
  PARSE_SYSTEM_PROMPT,
  buildAuditUserPrompt,
  buildClarifyUserPrompt,
  buildGenerateUserPrompt,
  buildParseUserPrompt,
} from './prompts';

type ErrorCode =
  | 'timeout'
  | 'network'
  | 'auth'
  | 'rate_limit'
  | 'http'
  | 'invalid_json'
  | 'schema_validation'
  | 'unknown';

export class LlmRequestError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly detail?: string;

  constructor(code: ErrorCode, message: string, retryable: boolean, detail?: string) {
    super(message);
    this.name = 'LlmRequestError';
    this.code = code;
    this.retryable = retryable;
    this.detail = detail;
  }
}

interface ContentPart {
  type?: string;
  text?: string;
  content?: string;
  thought?: boolean;
}

interface ChoiceMessage {
  content?: string | ContentPart[] | null;
  reasoning_content?: string | null;
  reasoning?: string | null;
  refusal?: string | null;
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: ChoiceMessage;
    delta?: ChoiceMessage;
    text?: string;
    finish_reason?: string | null;
  }>;
  /** OpenAI Responses API (`/v1/responses`) compatibility. */
  output_text?: string;
  output?: Array<{
    type?: string;
    text?: string;
    content?: ContentPart[];
  }>;
  /** Anthropic `/v1/messages` or custom gateway top-level content. */
  content?: string | ContentPart[];
  /** Ollama `/api/chat` top-level message. */
  message?: ChoiceMessage;
  /** Gemini native `generateContent` compatibility. */
  candidates?: Array<{
    content?: { parts?: ContentPart[] };
    finishReason?: string;
  }>;
  error?: string | { message?: string; code?: string | number; type?: string };
  code?: number | string;
  msg?: string;
  base_resp?: { status_code?: number; status_msg?: string };
}

type ModelListItem = string | { id?: string; name?: string };

type ModelsResponse =
  | ModelListItem[]
  | {
      data?: ModelListItem[];
      models?: ModelListItem[];
      error?: string | { message?: string };
    };

export type ChatMessageContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export type ChatMessageContent = string | ChatMessageContentPart[];

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: ChatMessageContent;
}

export interface ChatCompletionProgress {
  phase: 'connecting' | 'thinking' | 'writing';
  contentChars: number;
  reasoningChars: number;
  contentPreview?: string;
}

export interface ChatCompletionRequestOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Prefer incremental SSE streaming for faster time-to-first-token and live UI feedback. */
  preferStream?: boolean;
  onProgress?: (progress: ChatCompletionProgress) => void;
}

export interface LlmClientOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  onRequest?: (node: 'parse' | 'clarify' | 'generate' | 'audit') => void;
  onProgress?: (progress: LlmStreamProgress) => void;
  /** Prefer SSE streaming when calling the model (enabled automatically when `onProgress` is set). */
  preferStream?: boolean;
  /** External cancellation (e.g. the user starts a new review while a request is in flight). */
  signal?: AbortSignal;
}

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === 'AbortError';

const defaultFetch: typeof fetch = (...args) => globalThis.fetch(...args);

/** Models known to reject non-default `temperature` values (e.g. OpenAI o-series / gpt-5). */
const FIXED_TEMPERATURE_MODEL = /^(?:o1|o3|o4)(?:$|[-_])|^gpt-5/i;

export function isValidChatCompletionsUrl(baseUrl: string): boolean {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) return false;
  try {
    const parsed = new URL(base);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && Boolean(parsed.hostname)
      && /\/chat\/completions$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function resolveChatCompletionsUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) {
    throw new LlmRequestError('auth', '请先填写 API 地址（须填写到 /chat/completions）。', false);
  }
  if (!isValidChatCompletionsUrl(base)) {
    throw new LlmRequestError('auth', 'API 地址格式有误，须为以 /chat/completions 结尾的完整 http(s) 地址。', false);
  }
  return base;
}

export function resolveModelsUrl(baseUrl: string): string {
  return resolveChatCompletionsUrl(baseUrl).replace(/\/chat\/completions$/i, '/models');
}

function partsAsText(parts: ContentPart[]): string {
  return parts
    .map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (part.thought === true) return '';
      if (part.type === 'thinking' || part.type === 'reasoning' || part.type === 'redacted_thinking') {
        return '';
      }
      if (typeof part.text === 'string') return part.text;
      if (typeof part.content === 'string') return part.content;
      return '';
    })
    .join('')
    .trim();
}

function errorFromEnvelope(data: ChatCompletionResponse): string | null {
  if (typeof data.error === 'string' && data.error.trim()) return data.error.trim();
  if (data.error && typeof data.error === 'object') {
    const msg = data.error.message || (data.error.code ? String(data.error.code) : '');
    if (msg) return msg;
  }
  if (typeof data.code === 'number' && data.code !== 0 && data.code !== 200) {
    const msg = data.msg || (typeof (data as { message?: unknown }).message === 'string' ? (data as { message: string }).message : '');
    if (msg) return `${msg} (code ${data.code})`;
  }
  if (data.base_resp?.status_code && data.base_resp.status_code !== 0) {
    return data.base_resp.status_msg || `status_code ${data.base_resp.status_code}`;
  }
  return null;
}

const NODE_SECTION_PATTERNS: Record<
  LlmStreamProgress['node'],
  Array<[RegExp, string]>
> = {
  parse: [
    [/"reagents"\s*:/, '试剂提取'],
    [/"conditions"\s*:/, '操作条件'],
    [/"initialRisk"\s*:/, '风险初筛'],
    [/"next_action"\s*:/, '完备性判断'],
  ],
  clarify: [
    [/"reagents"\s*:/, '合并试剂'],
    [/"conditions"\s*:/, '更新条件'],
    [/"initialRisk"\s*:/, '风险重估'],
    [/"next_action"\s*:/, '完备性判断'],
  ],
  generate: [
    [/"compatibilityWarnings"\s*:/, '配伍禁忌'],
    [/"ppe"\s*:/, '个人防护'],
    [/"sop"\s*:/, '安全 SOP'],
    [/"emergencyProcedures"\s*:/, '应急处置'],
    [/"wasteStreams"\s*:/, '危废分类'],
    [/"reagentDisposition"\s*:/, '试剂去向'],
    [/"checklist"\s*:/, '安全自查'],
  ],
  audit: [
    [/"passed"\s*:/, '复核结论'],
    [/"issues"\s*:/, '问题清单'],
  ],
};

export function detectStreamSections(
  node: LlmStreamProgress['node'],
  content: string,
): string[] {
  if (!content) return [];
  return NODE_SECTION_PATTERNS[node]
    .filter(([pattern]) => pattern.test(content))
    .map(([, label]) => label);
}

interface SseAccumulator {
  content: string;
  reasoning: string;
  finishReason: string | null;
  lastError?: ChatCompletionResponse['error'];
  parsedAny: boolean;
}

function consumeSseLine(rawLine: string, acc: SseAccumulator): void {
  const line = rawLine.trim();
  if (!line.startsWith('data:')) return;
  const payload = line.slice(5).trim();
  if (!payload || payload === '[DONE]') return;
  try {
    const chunk = JSON.parse(payload) as ChatCompletionResponse & {
      type?: string;
      delta?: string;
    };
    acc.parsedAny = true;
    if (chunk.error) acc.lastError = chunk.error;

    // OpenAI Responses SSE (`response.output_text.delta`)
    if (chunk.type === 'response.output_text.delta' && typeof chunk.delta === 'string') {
      acc.content += chunk.delta;
      return;
    }

    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) acc.finishReason = choice.finish_reason;
    const delta = choice?.delta ?? choice?.message;
    if (typeof delta?.content === 'string') acc.content += delta.content;
    else if (Array.isArray(delta?.content)) acc.content += partsAsText(delta.content);
    else if (typeof choice?.text === 'string') acc.content += choice.text;

    const deltaReasoning = delta?.reasoning_content ?? delta?.reasoning;
    if (typeof deltaReasoning === 'string') acc.reasoning += deltaReasoning;
  } catch {
    // Ignore keepalive or partial comment lines.
  }
}

function finalizeSse(acc: SseAccumulator): ChatCompletionResponse | null {
  if (!acc.parsedAny) return null;
  return {
    ...(acc.lastError ? { error: acc.lastError } : {}),
    choices: [
      {
        message: {
          content: acc.content,
          ...(acc.reasoning ? { reasoning_content: acc.reasoning } : {}),
        },
        finish_reason: acc.finishReason,
      },
    ],
  };
}

/** Reassembles an OpenAI SSE (`data: {...}`) payload into a single response object. */
export function parseSseTranscript(raw: string): ChatCompletionResponse | null {
  const lines = raw.split(/\r?\n/);
  if (!lines.some((line) => line.startsWith('data:'))) return null;

  const acc: SseAccumulator = {
    content: '',
    reasoning: '',
    finishReason: null,
    parsedAny: false,
  };
  for (const rawLine of lines) {
    consumeSseLine(rawLine, acc);
  }
  return finalizeSse(acc);
}

async function readIncrementalStream(
  response: Response,
  onProgress?: (progress: ChatCompletionProgress) => void,
): Promise<{ bodyText: string; sseBody: ChatCompletionResponse | null }> {
  const reader = response.body?.getReader();
  if (!reader) {
    const bodyText = await response.text();
    const trimmed = bodyText.trim();
    const sseBody =
      trimmed.startsWith('data:') || trimmed.includes('\ndata:')
        ? parseSseTranscript(bodyText)
        : null;
    if (sseBody && onProgress) {
      const msg = sseBody.choices?.[0]?.message;
      const content = typeof msg?.content === 'string' ? msg.content : '';
      const reasoning = typeof msg?.reasoning_content === 'string' ? msg.reasoning_content : '';
      onProgress({
        phase: content ? 'writing' : reasoning ? 'thinking' : 'connecting',
        contentChars: content.length,
        reasoningChars: reasoning.length,
        contentPreview: content,
      });
    }
    return { bodyText, sseBody };
  }

  const decoder = new TextDecoder();
  const acc: SseAccumulator = {
    content: '',
    reasoning: '',
    finishReason: null,
    parsedAny: false,
  };
  let fullRaw = '';
  let lineBuffer = '';
  let lastEmit = 0;
  let lastPhase: ChatCompletionProgress['phase'] = 'connecting';

  const emitProgress = (force = false) => {
    if (!onProgress) return;
    const phase: ChatCompletionProgress['phase'] =
      acc.content.length > 0 ? 'writing' : acc.reasoning.length > 0 ? 'thinking' : 'connecting';
    const now = Date.now();
    if (!force && phase === lastPhase && now - lastEmit < 80) return;
    lastEmit = now;
    lastPhase = phase;
    onProgress({
      phase,
      contentChars: acc.content.length,
      reasoningChars: acc.reasoning.length,
      contentPreview: acc.content,
    });
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunkText = decoder.decode(value, { stream: true });
      fullRaw += chunkText;
      lineBuffer += chunkText;
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() ?? '';
      for (const line of lines) {
        consumeSseLine(line, acc);
      }
      if (acc.parsedAny) emitProgress(false);
    }
    const tail = decoder.decode();
    if (tail) {
      fullRaw += tail;
      lineBuffer += tail;
    }
    if (lineBuffer.trim()) {
      consumeSseLine(lineBuffer, acc);
    }
    if (acc.parsedAny) emitProgress(true);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release errors
    }
  }

  return { bodyText: fullRaw, sseBody: finalizeSse(acc) };
}

function summarizeDebug(url: string, status: number, bodyText: string, data: ChatCompletionResponse): string {
  const choice = data.choices?.[0];
  const finish = choice?.finish_reason ?? data.candidates?.[0]?.finishReason;
  const reasoning = choice?.message?.reasoning_content ?? choice?.message?.reasoning;
  const meta = [
    `HTTP ${status} (${url})`,
    finish ? `finish_reason=${finish}` : '',
    typeof reasoning === 'string' && reasoning.length > 0 ? `reasoning_chars=${reasoning.length}` : '',
  ].filter(Boolean).join(' · ');
  const preview = bodyText.replace(/\s+/g, ' ').trim().slice(0, 360);
  return preview ? `${meta} | 响应片段: ${preview}` : meta;
}

export function extractCompletionText(data: ChatCompletionResponse): string {
  const choice = data.choices?.[0];
  const content = choice?.message?.content ?? choice?.delta?.content;
  if (typeof content === 'string' && content.trim()) return content;
  if (Array.isArray(content)) {
    const text = partsAsText(content);
    if (text) return text;
  }
  if (typeof choice?.text === 'string' && choice.text.trim()) return choice.text;

  // OpenAI Responses API shapes
  if (typeof data.output_text === 'string' && data.output_text.trim()) return data.output_text;
  if (Array.isArray(data.output)) {
    const out = data.output
      .map((item) => {
        if (typeof item?.text === 'string') return item.text;
        if (Array.isArray(item?.content)) return partsAsText(item.content);
        return '';
      })
      .join('')
      .trim();
    if (out) return out;
  }

  // Anthropic `/v1/messages` or custom top-level content/message
  if (typeof data.content === 'string' && data.content.trim()) return data.content;
  if (Array.isArray(data.content)) {
    const text = partsAsText(data.content);
    if (text) return text;
  }
  if (typeof data.message?.content === 'string' && data.message.content.trim()) {
    return data.message.content;
  }
  if (Array.isArray(data.message?.content)) {
    const text = partsAsText(data.message.content);
    if (text) return text;
  }

  // Gemini native `candidates`
  const geminiParts = data.candidates?.[0]?.content?.parts;
  if (Array.isArray(geminiParts)) {
    const text = partsAsText(geminiParts);
    if (text) return text;
  }

  // Fallback for misconfigured reasoning endpoints that place the finished JSON in
  // `reasoning_content` and leave `content` empty with `finish_reason === "stop"`.
  if (choice?.finish_reason === 'stop') {
    const reasoning = choice.message?.reasoning_content ?? choice.message?.reasoning;
    if (typeof reasoning === 'string' && reasoning.trim().endsWith('}')) {
      return reasoning;
    }
  }

  return '';
}

interface RequestAttemptOptions {
  maxTokens?: number;
  omitTemperature?: boolean;
  stream?: boolean;
}

type CompletionAttemptResult =
  | { kind: 'ok'; text: string }
  | { kind: 'truncated'; error: LlmRequestError }
  | { kind: 'empty'; canRetryStream: boolean; error: LlmRequestError }
  | { kind: 'temperature_unsupported'; error: LlmRequestError }
  | { kind: 'stream_unsupported'; error: LlmRequestError }
  | { kind: 'max_tokens_out_of_range'; error: LlmRequestError };

async function requestCompletionOnce(
  settings: ModelSettings,
  messages: ChatMessage[],
  attempt: RequestAttemptOptions,
  options: Required<Pick<ChatCompletionRequestOptions, 'timeoutMs' | 'fetchImpl'>>
    & Pick<ChatCompletionRequestOptions, 'signal' | 'onProgress'>,
): Promise<CompletionAttemptResult> {
  if (options.signal?.aborted) {
    throw new LlmRequestError('unknown', '请求已取消。', false);
  }
  const url = resolveChatCompletionsUrl(settings.baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const cancel = () => controller.abort();
  options.signal?.addEventListener('abort', cancel, { once: true });

  try {
    options.onProgress?.({ phase: 'connecting', contentChars: 0, reasoningChars: 0 });
    const payload: Record<string, unknown> = {
      model: settings.model,
      messages,
    };
    if (!attempt.omitTemperature) payload.temperature = 0.1;
    if (attempt.maxTokens !== undefined) payload.max_tokens = attempt.maxTokens;
    if (attempt.stream) payload.stream = true;

    const response = await options.fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: attempt.stream ? 'text/event-stream, application/json' : 'application/json',
        Authorization: `Bearer ${settings.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    let bodyText: string;
    let body: ChatCompletionResponse | null = null;
    if (attempt.stream && response.ok) {
      const streamed = await readIncrementalStream(response, options.onProgress);
      bodyText = streamed.bodyText;
      body = streamed.sseBody;
    } else {
      bodyText = await response.text();
    }
    if (response.ok && !bodyText.trim()) {
      return {
        kind: 'empty',
        canRetryStream: !attempt.stream,
        error: new LlmRequestError(
          'invalid_json',
          `模型接口返回了空响应（HTTP ${response.status}），请检查 Base URL 与服务状态。`,
          true,
          `URL: ${url}`,
        ),
      };
    }

    const trimmed = bodyText.trim();
    if (!body && (trimmed.startsWith('data:') || trimmed.includes('\ndata:'))) {
      body = parseSseTranscript(bodyText);
    }
    if (!body && trimmed) {
      try {
        body = JSON.parse(bodyText) as ChatCompletionResponse;
      } catch {
        if (response.ok) {
          const isHtml = /^<!doctype html|^<html/i.test(trimmed);
          throw new LlmRequestError(
            'invalid_json',
            isHtml
              ? 'API 地址返回了网页（HTML）而非模型接口响应，请检查 Base URL 是否填写正确。'
              : '模型服务返回了非 JSON 响应，请检查接口地址。',
            !isHtml,
            `URL: ${url} | 响应片段: ${trimmed.replace(/\s+/g, ' ').slice(0, 300)}`,
          );
        }
      }
    }
    const parsedBody: ChatCompletionResponse = body ?? {};

    if (!response.ok) {
      const envelopeMessage = errorFromEnvelope(parsedBody);
      const serverMessage =
        envelopeMessage?.slice(0, 360) || bodyText.slice(0, 360) || response.statusText;
      if (response.status === 400 && /temperature/i.test(serverMessage)) {
        return {
          kind: 'temperature_unsupported',
          error: new LlmRequestError('http', `模型不支持当前 temperature 参数：${serverMessage}`, false, serverMessage),
        };
      }
      if (response.status === 400 && attempt.stream && /stream/i.test(serverMessage)) {
        return {
          kind: 'stream_unsupported',
          error: new LlmRequestError('http', `模型不支持流式输出：${serverMessage}`, false, serverMessage),
        };
      }
      if (response.status === 400 && /max_tokens/i.test(serverMessage) && attempt.maxTokens) {
        return {
          kind: 'max_tokens_out_of_range',
          error: new LlmRequestError('http', `模型 max_tokens 超出范围：${serverMessage}`, false, serverMessage),
        };
      }
      if (response.status === 401 || response.status === 403) {
        throw new LlmRequestError('auth', 'API 鉴权失败，请检查 API Key。', false, serverMessage);
      }
      if (response.status === 404) {
        throw new LlmRequestError(
          'http',
          `接口或模型不存在（HTTP 404），请打开「模型设置」检查 Base URL 与模型名称（当前：${settings.model}）。`,
          false,
          serverMessage,
        );
      }
      if (response.status === 429) {
        throw new LlmRequestError(
          'rate_limit',
          '模型请求过于频繁或额度受限，请稍后重试本步骤。',
          true,
          serverMessage,
        );
      }
      throw new LlmRequestError(
        'http',
        `模型接口返回 HTTP ${response.status}${envelopeMessage ? `：${envelopeMessage.slice(0, 120)}` : '，请检查配置后重试。'}`,
        response.status >= 500,
        serverMessage,
      );
    }

    // Some gateways return HTTP 200 with `{ error: { message: "..." } }` or `{ code: 4xx, msg: "..." }`.
    const okEnvelopeError = errorFromEnvelope(parsedBody);
    if (okEnvelopeError && !parsedBody.choices?.length) {
      const authLike = /key|token|auth|unauthorized|令牌|密钥|鉴权/i.test(okEnvelopeError);
      throw new LlmRequestError(
        authLike ? 'auth' : 'http',
        `模型服务返回错误：${okEnvelopeError.slice(0, 160)}`,
        !authLike,
        summarizeDebug(url, response.status, bodyText, parsedBody),
      );
    }

    const choice = parsedBody.choices?.[0];
    if (choice?.message?.refusal) {
      throw new LlmRequestError(
        'http',
        '模型拒绝生成本次安全审查内容，请重试或更换模型。',
        true,
        choice.message.refusal,
      );
    }
    if (choice?.finish_reason === 'content_filter' || choice?.finish_reason === 'sensitive') {
      throw new LlmRequestError(
        'http',
        '模型输出触发了服务端内容安全过滤（实验涉及剧毒或强氧化剂时部分接口可能误拦截），请重试或更换模型。',
        true,
        summarizeDebug(url, response.status, bodyText, parsedBody),
      );
    }

    const text = extractCompletionText(parsedBody);
    if (text) {
      // If `finish_reason === "length"` cut off the JSON mid-object, retry with a higher token cap.
      if (choice?.finish_reason === 'length' && !text.trim().endsWith('}') && !text.includes('```')) {
        return {
          kind: 'truncated',
          error: new LlmRequestError(
            'invalid_json',
            '模型输出因 Token 上限被截断，JSON 未生成完整。建议切换为快速模型（如 deepseek-flash）或重试。',
            true,
            summarizeDebug(url, response.status, bodyText, parsedBody),
          ),
        };
      }
      return { kind: 'ok', text };
    }

    if (choice?.finish_reason === 'length') {
      return {
        kind: 'truncated',
        error: new LlmRequestError(
          'invalid_json',
          '推理模型在思考阶段耗尽了输出 Token 上限，未生成最终 JSON。建议在「模型设置」中切换为快速模型（如 deepseek-flash）后重试。',
          true,
          summarizeDebug(url, response.status, bodyText, parsedBody),
        ),
      };
    }

    return {
      kind: 'empty',
      canRetryStream: !attempt.stream && Boolean(parsedBody.choices?.length),
      error: new LlmRequestError(
        'invalid_json',
        '模型未返回可解析的文本内容，请展开「技术详情」核对模型名称与 Base URL，或切换模型后重试。',
        true,
        summarizeDebug(url, response.status, bodyText, parsedBody),
      ),
    };
  } catch (error) {
    if (error instanceof LlmRequestError) throw error;
    if (isAbortError(error)) {
      if (options.signal?.aborted) {
        throw new LlmRequestError('unknown', '请求已取消。', false);
      }
      throw new LlmRequestError(
        'timeout',
        `模型请求超时（${Math.round(options.timeoutMs / 1000)} 秒）。若使用深度推理模型，可切换为快速模型（如 deepseek-flash）或重试本步骤。`,
        true,
      );
    }
    if (error instanceof TypeError) {
      throw new LlmRequestError(
        'network',
        '无法连接模型接口。请检查网络、Base URL 及浏览器的跨域设置。',
        true,
        error.message,
      );
    }
    throw new LlmRequestError(
      'unknown',
      '模型调用发生未知错误，请重试本步骤。',
      true,
      error instanceof Error ? error.message : undefined,
    );
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
  }
}

export async function requestChatCompletionText(
  settings: ModelSettings,
  messages: ChatMessage[],
  options: ChatCompletionRequestOptions = {},
): Promise<string> {
  const normalized: ModelSettings = {
    baseUrl: settings.baseUrl.trim(),
    apiKey: settings.apiKey.trim(),
    model: settings.model.trim(),
  };
  if (!normalized.apiKey) {
    throw new LlmRequestError('auth', '未配置 API Key，请打开模型设置或使用离线演示模式。', false);
  }
  if (!normalized.model) {
    throw new LlmRequestError('auth', '未配置模型名称，请打开模型设置。', false);
  }

  const resolvedOptions = {
    timeoutMs: options.timeoutMs ?? 120_000,
    fetchImpl: options.fetchImpl ?? defaultFetch,
    signal: options.signal,
    onProgress: options.onProgress,
  };

  let omitTemp = FIXED_TEMPERATURE_MODEL.test(normalized.model);
  let useStream = Boolean(options.preferStream || options.onProgress);
  let result = await requestCompletionOnce(
    normalized,
    messages,
    { omitTemperature: omitTemp, stream: useStream },
    resolvedOptions,
  );

  // 1a. Model rejected `stream: true`
  if (result.kind === 'stream_unsupported' && useStream) {
    useStream = false;
    result = await requestCompletionOnce(
      normalized,
      messages,
      { omitTemperature: omitTemp, stream: false },
      resolvedOptions,
    );
  }

  // 1b. Model rejected `temperature: 0.1` (e.g. kimi-k2.5 / reasoning model behind alias)
  if (result.kind === 'temperature_unsupported' && !omitTemp) {
    omitTemp = true;
    result = await requestCompletionOnce(
      normalized,
      messages,
      { omitTemperature: true, stream: useStream },
      resolvedOptions,
    );
  }

  // 2. Server's default `max_tokens` was too small and cut off thinking/output (`finish_reason: length`)
  if (result.kind === 'truncated') {
    let retry = await requestCompletionOnce(
      normalized,
      messages,
      { omitTemperature: true, maxTokens: 32_768, stream: useStream },
      resolvedOptions,
    );
    if (retry.kind === 'max_tokens_out_of_range') {
      retry = await requestCompletionOnce(
        normalized,
        messages,
        { omitTemperature: true, maxTokens: 16_384, stream: useStream },
        resolvedOptions,
      );
    }
    if (retry.kind === 'max_tokens_out_of_range') {
      retry = await requestCompletionOnce(
        normalized,
        messages,
        { omitTemperature: true, maxTokens: 8_192, stream: useStream },
        resolvedOptions,
      );
    }
    result = retry;
  }

  // 3. Some OpenAI-compatible relays return empty `choices[0].message.content` unless `stream: true` is used
  if (result.kind === 'empty' && result.canRetryStream) {
    try {
      const streamed = await requestCompletionOnce(
        normalized,
        messages,
        { omitTemperature: omitTemp, stream: true },
        resolvedOptions,
      );
      if (streamed.kind === 'ok') return streamed.text;
    } catch {
      // Keep the original diagnostic error if the server does not support streaming.
    }
  }

  // 4. Conversely, if streaming yielded empty text on a quirky relay, try non-streaming once
  if (result.kind === 'empty' && useStream) {
    try {
      const fallback = await requestCompletionOnce(
        normalized,
        messages,
        { omitTemperature: omitTemp, stream: false },
        resolvedOptions,
      );
      if (fallback.kind === 'ok') return fallback.text;
    } catch {
      // Keep the original diagnostic error.
    }
  }

  if (result.kind === 'ok') return result.text;
  throw result.error;
}

export class LlmEngine implements AgentEngine {
  private readonly settings: ModelSettings;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onRequest?: LlmClientOptions['onRequest'];
  private readonly onProgress?: LlmClientOptions['onProgress'];
  private readonly preferStream: boolean;
  private readonly signal?: AbortSignal;

  constructor(settings: ModelSettings, options: LlmClientOptions = {}) {
    this.settings = {
      baseUrl: settings.baseUrl.trim(),
      apiKey: settings.apiKey.trim(),
      model: settings.model.trim(),
    };
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    this.onRequest = options.onRequest;
    this.onProgress = options.onProgress;
    this.preferStream = Boolean(options.preferStream || options.onProgress);
    this.signal = options.signal;
  }

  async parse(input: ExperimentInput): Promise<ParseResult> {
    return this.runJsonNode('parse', PARSE_SYSTEM_PROMPT, buildParseUserPrompt(input), validateParseResult);
  }

  async clarify(context: SessionContext): Promise<ParseResult> {
    return this.runJsonNode(
      'clarify',
      CLARIFY_SYSTEM_PROMPT,
      buildClarifyUserPrompt(context),
      validateParseResult,
    );
  }

  async generate(context: SessionContext, correctionIssues: string[]): Promise<SafetyDraft> {
    return this.runJsonNode(
      'generate',
      GENERATE_SYSTEM_PROMPT,
      buildGenerateUserPrompt(context, correctionIssues),
      validateSafetyDraft,
    );
  }

  async audit(context: SessionContext, draft: SafetyDraft): Promise<AiAuditResult> {
    return this.runJsonNode(
      'audit',
      AUDIT_SYSTEM_PROMPT,
      buildAuditUserPrompt(context, draft),
      validateAiAuditResult,
    );
  }

  private async runJsonNode<T>(
    node: 'parse' | 'clarify' | 'generate' | 'audit',
    system: string,
    user: string,
    validate: (raw: string) => T,
  ): Promise<T> {
    if (!this.settings.apiKey) {
      throw new LlmRequestError('auth', '未配置 API Key，请打开模型设置或使用离线演示模式。', false);
    }
    if (!this.settings.model) {
      throw new LlmRequestError('auth', '未配置模型名称，请打开模型设置。', false);
    }

    this.onRequest?.(node);
    // Do NOT set a low `max_tokens` upfront: reasoning models (deepseek-v4-pro, deepseek-flash, Qwen3,
    // GLM, Gemini thinking, etc.) count thinking tokens against `max_tokens` and return
    // empty `content` if capped at 2000–3500. Let the provider use the model's native limit,
    // and only escalate `max_tokens` on `finish_reason === "length"`.
    const raw = await requestChatCompletionText(
      this.settings,
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      {
        timeoutMs: this.timeoutMs,
        fetchImpl: this.fetchImpl,
        signal: this.signal,
        preferStream: this.preferStream,
        ...(this.onProgress
          ? {
              onProgress: (progress) => {
                this.onProgress?.({
                  node,
                  phase: progress.phase,
                  contentChars: progress.contentChars,
                  reasoningChars: progress.reasoningChars,
                  detectedSections: detectStreamSections(node, progress.contentPreview ?? ''),
                });
              },
            }
          : {}),
      },
    );
    try {
      return validate(raw);
    } catch (error) {
      if (error instanceof AgentOutputError) {
        throw new LlmRequestError(error.code, error.message, true, error.detail);
      }
      throw new LlmRequestError(
        'schema_validation',
        '模型结果校验失败，请重试本步骤。',
        true,
      );
    }
  }
}

export function createLlmEngine(settings: ModelSettings, options?: LlmClientOptions): LlmEngine {
  return new LlmEngine(settings, options);
}

function extractModelId(item: ModelListItem): string {
  if (typeof item === 'string') return item.trim();
  if (item && typeof item === 'object') {
    if (typeof item.id === 'string') return item.id.trim();
    if (typeof item.name === 'string') return item.name.trim();
  }
  return '';
}

export async function fetchModelIds(
  settings: Pick<ModelSettings, 'baseUrl' | 'apiKey'>,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<string[]> {
  const baseUrl = settings.baseUrl.trim();
  const apiKey = settings.apiKey.trim();
  if (!baseUrl) throw new LlmRequestError('auth', '请先填写 API 地址。', false);
  if (!apiKey) throw new LlmRequestError('auth', '请先填写 API Key。', false);
  if (options.signal?.aborted) throw new LlmRequestError('unknown', '请求已取消。', false);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
  const cancel = () => controller.abort();
  options.signal?.addEventListener('abort', cancel, { once: true });
  const request = options.fetchImpl ?? defaultFetch;

  try {
    const response = await request(resolveModelsUrl(baseUrl), {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    const bodyText = await response.text();
    let body: ModelsResponse = {};
    try {
      body = bodyText ? JSON.parse(bodyText) as ModelsResponse : {};
    } catch {
      throw new LlmRequestError('invalid_json', '模型列表返回了非 JSON 响应，请检查 API 地址。', true, bodyText.slice(0, 300));
    }
    const errText = !Array.isArray(body)
      ? (typeof body.error === 'string' ? body.error : body.error?.message)
      : undefined;
    if (!response.ok) {
      const detail = errText?.slice(0, 300) || bodyText.slice(0, 300) || response.statusText;
      if (response.status === 401 || response.status === 403) {
        throw new LlmRequestError('auth', '拉取模型列表鉴权失败，请检查 API Key。', false, detail);
      }
      if (response.status === 429) {
        throw new LlmRequestError('rate_limit', '模型列表请求过于频繁，请稍后重试。', true, detail);
      }
      throw new LlmRequestError('http', `模型列表接口返回 HTTP ${response.status}。`, response.status >= 500, detail);
    }

    const entries = Array.isArray(body)
      ? body
      : Array.isArray(body.data)
        ? body.data
        : Array.isArray(body.models)
          ? body.models
          : [];
    const ids = entries.map(extractModelId).filter(Boolean);
    if (!ids.length) throw new LlmRequestError('schema_validation', '模型列表为空或格式不受支持。', true);
    return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
  } catch (error) {
    if (error instanceof LlmRequestError) throw error;
    if (isAbortError(error)) {
      if (options.signal?.aborted) {
        throw new LlmRequestError('unknown', '请求已取消。', false);
      }
      throw new LlmRequestError('timeout', '拉取模型列表超时，请重试。', true);
    }
    if (error instanceof TypeError) {
      throw new LlmRequestError('network', '无法连接模型列表接口，请检查网络、API 地址及跨域设置。', true, error.message);
    }
    throw new LlmRequestError('unknown', '拉取模型列表失败，请重试。', true, error instanceof Error ? error.message : undefined);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
  }
}
