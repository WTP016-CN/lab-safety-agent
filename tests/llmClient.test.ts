import { describe, expect, it, vi } from 'vitest';
import {
  LlmEngine,
  LlmRequestError,
  detectStreamSections,
  extractCompletionText,
  fetchModelIds,
  isValidChatCompletionsUrl,
  parseSseTranscript,
  requestChatCompletionText,
  resolveChatCompletionsUrl,
  resolveModelsUrl,
} from '../src/agent/llmClient';
import type { LlmStreamProgress } from '../src/agent/types';
import { cleanJsonText, parseAgentJson, validateSafetyDraft } from '../src/agent/schemas';
import { createSession } from '../src/agent/stateMachine';
import { DEFAULT_SETTINGS, loadSettings } from '../src/utils/storage';

const auditOkJson = '{"passed":true,"issues":[]}';

const sampleDraft = {
  draftId: 'd1',
  attempt: 1,
  riskLevel: 'high' as const,
  riskRationale: ['r'],
  compatibilityWarnings: [],
  ppe: { requiredPpe: [{ item: 'a', specification: 'b', reason: 'c' }], ventilation: 'v', additionalControls: [] },
  sop: [{ order: 1, title: 't', actions: ['a'], safetyNotes: [] }],
  emergencyProcedures: [{ scenario: 's', immediateActions: ['a'] }],
  wasteStreams: [{
    id: 'w1',
    category: 'heavy_metal' as const,
    bucketLabel: '含铬废液',
    mainComponents: ['重铬酸钾'],
    hazardTags: ['chromium_vi' as const],
    forbiddenItems: ['有机物'],
    containerSpec: '桶',
    storageNotes: '通风',
  }],
  reagentDisposition: [{ reagentName: '重铬酸钾', destination: 'waste_stream' as const, wasteStreamId: 'w1', note: 'n' }],
  checklist: ['c'],
};

describe('model endpoint helpers', () => {
  it('maps full chat completion endpoints to the models endpoint and rejects incomplete URLs', () => {
    expect(isValidChatCompletionsUrl('https://api.deepseek.com/chat/completions')).toBe(true);
    expect(isValidChatCompletionsUrl('https://api.example.com/v1')).toBe(false);
    expect(resolveChatCompletionsUrl('https://api.example.com/v1/chat/completions/')).toBe('https://api.example.com/v1/chat/completions');
    expect(resolveModelsUrl('https://api.deepseek.com/chat/completions')).toBe('https://api.deepseek.com/models');
    expect(resolveModelsUrl('https://api.example.com/v1/chat/completions')).toBe('https://api.example.com/v1/models');
    expect(() => resolveChatCompletionsUrl('https://api.example.com/v1')).toThrow(LlmRequestError);
    expect(() => resolveModelsUrl('https://api.example.com/v1')).toThrow(LlmRequestError);
  });

  it('extracts sorted unique model ids', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-flash' }, { id: 'deepseek-flash' }] })));
    const models = await fetchModelIds({ baseUrl: 'https://api.example.com/v1/chat/completions', apiKey: 'sk-test' }, { fetchImpl });
    expect(models).toEqual(['deepseek-flash', 'deepseek-v4-pro']);
    expect(fetchImpl).toHaveBeenCalledWith('https://api.example.com/v1/models', expect.objectContaining({ headers: { Authorization: 'Bearer sk-test' } }));
  });

  it('supports models array responses and external AbortSignal in fetchModelIds', async () => {
    const fetchModels = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ models: [{ id: 'qwen-max' }, { id: 'deepseek-flash' }] })),
    );
    const list = await fetchModelIds(
      { baseUrl: 'https://api.example.com/v1/chat/completions', apiKey: 'sk-test' },
      { fetchImpl: fetchModels as typeof fetch },
    );
    expect(list).toEqual(['deepseek-flash', 'qwen-max']);

    const controller = new AbortController();
    const abortingFetch = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const pending = fetchModelIds(
      { baseUrl: 'https://api.example.com/v1/chat/completions', apiKey: 'sk-test' },
      { fetchImpl: abortingFetch as typeof fetch, signal: controller.signal },
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ retryable: false });
  });

  it('sends multimodal messages through requestChatCompletionText', async () => {
    let sentMessages: unknown;
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sentMessages = (JSON.parse(String(init?.body)) as { messages?: unknown }).messages;
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"title":"COD"}' } }] }));
    });
    const text = await requestChatCompletionText(
      { baseUrl: 'https://api.example.com/v1/chat/completions', apiKey: 'sk-test', model: 'gpt-4o' },
      [{
        role: 'user',
        content: [
          { type: 'text', text: '识别实验' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAA' } },
        ],
      }],
      { fetchImpl: fetchImpl as typeof fetch },
    );
    expect(text).toBe('{"title":"COD"}');
    expect(Array.isArray(sentMessages)).toBe(true);
  });
});

describe('real-world LLM compatibility', () => {
  it('does not send a low max_tokens upfront and retries when reasoning exhausts default tokens', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push(body);
      if (calls.length === 1) {
        // Server default max_tokens ran out during reasoning_content
        return new Response(JSON.stringify({
          choices: [{
            message: { role: 'assistant', content: null, reasoning_content: '正在推导试剂危险性…' },
            finish_reason: 'length',
          }],
        }));
      }
      return new Response(JSON.stringify({
        choices: [{
          message: { role: 'assistant', content: auditOkJson, reasoning_content: '思考完毕' },
          finish_reason: 'stop',
        }],
      }));
    });

    const engine = new LlmEngine(
      { baseUrl: 'https://api.deepseek.com/chat/completions', apiKey: 'sk-test', model: 'deepseek-v4-pro' },
      { fetchImpl: fetchImpl as typeof fetch },
    );
    const res = await engine.audit(createSession({ name: 'n', procedure: 'p', reagentListText: 'r' }), sampleDraft);
    expect(res).toEqual({ passed: true, issues: [] });
    expect(calls[0].max_tokens).toBeUndefined();
    expect(calls[1].max_tokens).toBe(32_768);
  });

  it('falls back to stream:true SSE when a relay returns empty non-streaming content', async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (!body.stream) {
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
        }));
      }
      const sse = [
        'data: {"choices":[{"delta":{"reasoning_content":"先思考"}}]}',
        'data: {"choices":[{"delta":{"content":"{\\"passed\\":true,"}}]}',
        'data: {"choices":[{"delta":{"content":"\\"issues\\":[]}"}},{"finish_reason":"stop"}]}',
        'data: [DONE]',
      ].join('\n');
      return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } });
    });

    const engine = new LlmEngine(
      { baseUrl: 'https://relay.example.com/v1/chat/completions', apiKey: 'sk-test', model: 'deepseek-flash' },
      { fetchImpl: fetchImpl as typeof fetch },
    );
    const res = await engine.audit(createSession({ name: 'n', procedure: 'p', reagentListText: 'r' }), sampleDraft);
    expect(res).toEqual({ passed: true, issues: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('surfaces HTTP-200 gateway error envelopes instead of opaque empty-content errors', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: '模型 deepseek-unknown 不存在' } }), { status: 200 }),
    );
    const engine = new LlmEngine(
      { baseUrl: 'https://relay.example.com/v1/chat/completions', apiKey: 'sk-test', model: 'deepseek-unknown' },
      { fetchImpl },
    );
    await expect(
      engine.audit(createSession({ name: 'n', procedure: 'p', reagentListText: 'r' }), sampleDraft),
    ).rejects.toThrow(/deepseek-unknown 不存在/);
  });

  it('attaches diagnostic detail when a response genuinely has no text', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 }));
    const engine = new LlmEngine(
      { baseUrl: 'https://relay.example.com/v1/chat/completions', apiKey: 'sk-test', model: 'deepseek-flash' },
      { fetchImpl },
    );
    try {
      await engine.audit(createSession({ name: 'n', procedure: 'p', reagentListText: 'r' }), sampleDraft);
      expect.fail('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(LlmRequestError);
      expect((err as LlmRequestError).detail).toContain('HTTP 200');
      expect((err as LlmRequestError).detail).toContain('{"status":"ok"}');
    }
  });

  it('strips <think> blocks containing braces/fences before parsing JSON', () => {
    const raw = `<think>\n如果信息不全应返回 {"next_action": "CLARIFY"}\n\`\`\`json\n{"fake":1}\n\`\`\`\n</think>\n\`\`\`json\n{"passed":true,"issues":[]}\n\`\`\``;
    expect(cleanJsonText(raw)).toBe('{"passed":true,"issues":[]}');
    expect(parseAgentJson(raw)).toEqual({ passed: true, issues: [] });
  });

  it('extracts text across Responses, Anthropic thinking blocks, and SSE transcripts', () => {
    expect(extractCompletionText({
      content: [
        { type: 'thinking', text: 'internal thoughts' },
        { type: 'output_text', text: '{"passed":true,"issues":[]}' },
      ],
    })).toBe('{"passed":true,"issues":[]}');

    const sseParsed = parseSseTranscript('data: {"type":"response.output_text.delta","delta":"{\\"ok\\":1}"}\ndata: [DONE]');
    expect(sseParsed && extractCompletionText(sseParsed)).toBe('{"ok":1}');
  });

  it('ignores placeholder wasteStreamId when destination is not waste_stream', () => {
    const validated = validateSafetyDraft(JSON.stringify({
      ...sampleDraft,
      reagentDisposition: [
        ...sampleDraft.reagentDisposition,
        { reagentName: '双氧水', destination: 'reacted_or_consumed', wasteStreamId: '无', note: '反应完全分解' },
      ],
    }));
    expect(validated.reagentDisposition[1].wasteStreamId).toBeUndefined();
  });

  it('defaults to deepseek-flash, preserves V4 models, and migrates stale deepseek-chat on DeepSeek', () => {
    expect(DEFAULT_SETTINGS.model).toBe('deepseek-flash');

    const store = { value: '' };
    vi.stubGlobal('localStorage', {
      getItem: () => store.value || null,
      setItem: (_key: string, val: string) => { store.value = val; },
    });
    try {
      store.value = JSON.stringify({ baseUrl: 'https://api.deepseek.com/chat/completions', apiKey: 'sk-1', model: 'deepseek-flash' });
      expect(loadSettings().model).toBe('deepseek-flash');

      store.value = JSON.stringify({ baseUrl: 'https://api.deepseek.com/chat/completions', apiKey: 'sk-1', model: 'deepseek-v4-pro' });
      expect(loadSettings().model).toBe('deepseek-v4-pro');

      store.value = JSON.stringify({ baseUrl: 'https://api.deepseek.com/chat/completions', apiKey: 'sk-1', model: 'deepseek-chat' });
      expect(loadSettings().model).toBe('deepseek-flash');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('incremental SSE streaming & progress telemetry', () => {
  it('detectStreamSections identifies generated JSON sections per workflow node', () => {
    expect(detectStreamSections('generate', '')).toEqual([]);
    expect(
      detectStreamSections(
        'parse',
        '{"experimentSummary":"COD","reagents":[],"conditions":[],"initialRisk":"high","next_action":"GENERATE"}',
      ),
    ).toEqual(['试剂提取', '操作条件', '风险初筛', '完备性判断']);
    expect(
      detectStreamSections(
        'generate',
        '{"compatibilityWarnings":[],"ppe":{},"sop":[],"wasteStreams":[]}',
      ),
    ).toEqual(['配伍禁忌', '个人防护', '安全 SOP', '危废分类']);
    expect(detectStreamSections('audit', '{"passed":true,"issues":[]}')).toEqual([
      '复核结论',
      '问题清单',
    ]);
  });

  it('emits connecting -> thinking -> writing progress and detected sections during incremental SSE', async () => {
    const encoder = new TextEncoder();
    const chunks = [
      'data: {"choices":[{"delta":{"reasoning_content":"分析试剂危险特性"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"{\\"passed\\":true,"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"\\"issues\\":[]}"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ];

    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.stream).toBe(true);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const events: LlmStreamProgress[] = [];
    const engine = new LlmEngine(
      { baseUrl: 'https://api.example.com/v1/chat/completions', apiKey: 'sk-test', model: 'deepseek-flash' },
      {
        fetchImpl: fetchImpl as typeof fetch,
        onProgress: (progress) => events.push({ ...progress, detectedSections: [...progress.detectedSections] }),
      },
    );

    const result = await engine.audit(
      createSession({ name: 'COD', procedure: '回流', reagentListText: '重铬酸钾' }),
      sampleDraft,
    );
    expect(result).toEqual({ passed: true, issues: [] });
    expect(events.map((e) => e.phase)).toEqual(expect.arrayContaining(['connecting', 'thinking', 'writing']));
    expect(events.every((e) => e.node === 'audit')).toBe(true);
    const thinking = events.find((e) => e.phase === 'thinking');
    expect(thinking?.reasoningChars).toBeGreaterThan(0);
    const finalEvent = events.at(-1);
    expect(finalEvent?.phase).toBe('writing');
    expect(finalEvent?.contentChars).toBe(auditOkJson.length);
    expect(finalEvent?.detectedSections).toEqual(['复核结论', '问题清单']);
  });

  it('falls back to non-streaming when a provider rejects stream:true with HTTP 400', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push(body);
      if (body.stream) {
        return new Response(
          JSON.stringify({ error: { message: 'Unsupported parameter: stream is not supported for this model' } }),
          { status: 400 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: auditOkJson }, finish_reason: 'stop' }],
        }),
        { status: 200 },
      );
    });

    const text = await requestChatCompletionText(
      { baseUrl: 'https://api.example.com/v1/chat/completions', apiKey: 'sk-test', model: 'custom-model' },
      [{ role: 'user', content: 'audit' }],
      { fetchImpl: fetchImpl as typeof fetch, preferStream: true },
    );

    expect(text).toBe(auditOkJson);
    expect(calls).toHaveLength(2);
    expect(calls[0].stream).toBe(true);
    expect(calls[1].stream).toBeUndefined();
  });
});
