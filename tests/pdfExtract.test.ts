import { describe, expect, it, vi } from 'vitest';
import {
  applyPdfExtraction,
  splitExperimentText,
  structureExperimentTextWithAi,
} from '../src/utils/pdfExtract';

const testSettings = {
  baseUrl: 'https://api.example.com/v1/chat/completions',
  apiKey: 'sk-test',
  model: 'deepseek-flash',
};

describe('PDF text import', () => {
  it('falls back to full text when sections cannot be identified', () => {
    const result = splitExperimentText('实验名称：COD 测定\n加入试剂并加热');
    expect(result.title).toContain('COD');
    expect(result.procedure).toContain('加入试剂');
    expect(result.reagentListText).toBe('');
  });

  it('splits procedure and reagent sections when headings are present', () => {
    const result = splitExperimentText('实验名称：COD 测定\n实验步骤：加入试剂并加热\n试剂清单：浓硫酸');
    expect(result.procedure).toContain('加入试剂');
    expect(result.reagentListText).toContain('浓硫酸');
  });

  it('merges extraction without overwriting an existing name or reagent list', () => {
    const merged = applyPdfExtraction(
      { name: '已有名称', procedure: '已有步骤', reagentListText: '已有试剂' },
      { title: '识别名称', procedure: '识别步骤', reagentListText: '', pageCount: 1, visionPageCount: 0, mode: 'text' },
    );
    expect(merged.name).toBe('已有名称');
    expect(merged.procedure).toContain('已有步骤');
    expect(merged.procedure).toContain('识别步骤');
    expect(merged.reagentListText).toBe('已有试剂');
  });

  it('extracts reagent sub-block from textbook combined 仪器与试剂 and 测定步骤 headings', () => {
    const textbook = [
      '实验三 重铬酸钾法测定水样化学需氧量（COD）',
      '一、实验目的',
      '掌握 COD 的测定原理。',
      '二、仪器与试剂',
      '1. 仪器：回流装置、50 mL 酸式滴定管、加热电炉。',
      '2. 试剂：重铬酸钾标准溶液（0.2500 mol/L）',
      '硫酸银-浓硫酸溶液（10 g/L）',
      '硫酸汞结晶（0.4 g）',
      '三、测定步骤',
      '取 20.00 mL 水样置于锥形瓶中，加入 0.4 g 硫酸汞与 10.00 mL 重铬酸钾，再缓慢加入 30 mL 硫酸银-硫酸溶液，加热回流 2 h。',
      '四、思考题',
      '为什么加入硫酸汞？',
    ].join('\n');

    const result = splitExperimentText(textbook);
    expect(result.title).toContain('重铬酸钾法测定水样化学需氧量');
    expect(result.reagentListText).toContain('重铬酸钾标准溶液');
    expect(result.reagentListText).toContain('硫酸汞结晶');
    expect(result.reagentListText).not.toContain('酸式滴定管');
    expect(result.procedure).toContain('加热回流 2 h');
    expect(result.procedure).not.toContain('为什么加入硫酸汞');
  });

  it('uses AI to semantically separate textbook title, procedure, and reagents', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: '纳氏试剂分光光度法测定氨氮',
                  procedure: '1. 取 50 mL 水样于比色管中。\n2. 加入 1.0 mL 酒石酸钾钠溶液混匀。\n3. 加入 1.0 mL 纳氏试剂显色 10 min 后于 420 nm 测定吸光度。',
                  reagents: '纳氏试剂（含碘化汞、碘化钾、氢氧化钠，1.0 mL）\n酒石酸钾钠溶液（500 g/L，1.0 mL）',
                }),
              },
            },
          ],
        }),
      ),
    );

    const parsed = await structureExperimentTextWithAi(
      '环境监测实验讲义 第三章 氨氮测定 正文略...',
      testSettings,
      { fetchImpl: fetchImpl as typeof fetch },
    );
    expect(parsed.title).toBe('纳氏试剂分光光度法测定氨氮');
    expect(parsed.procedure).toContain('420 nm 测定吸光度');
    expect(parsed.reagentListText).toContain('纳氏试剂');
    expect(parsed.reagentListText).toContain('酒石酸钾钠溶液');
  });

  it('parses AI output with <think> blocks, fenced JSON, and structured arrays', async () => {
    const rawContent = [
      '<think>分析教材段落结构……</think>',
      '```json',
      JSON.stringify({
        name: '土壤重金属微波消解前处理',
        steps: ['称取 0.25 g 过筛土样于消解罐', '加入硝酸 6 mL、氢氟酸 2 mL、盐酸 2 mL 密闭消解'],
        reagents: [
          { name: '浓硝酸', concentration: '65%', amount: '6 mL', cas: '7697-37-2' },
          { name: '氢氟酸', concentration: '40%', amount: '2 mL' },
        ],
      }),
      '```',
    ].join('\n');

    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: rawContent } }] })),
    );

    const parsed = await structureExperimentTextWithAi('实验四 土壤消解', testSettings, {
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(parsed.title).toBe('土壤重金属微波消解前处理');
    expect(parsed.procedure).toContain('称取 0.25 g');
    expect(parsed.procedure).toContain('密闭消解');
    expect(parsed.reagentListText).toContain('浓硝酸（65%，6 mL，CAS 7697-37-2）');
    expect(parsed.reagentListText).toContain('氢氟酸（40%，2 mL）');
  });

  it('supports SSE streaming responses during AI textbook structuring', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"{\\"title\\":\\"水质总磷测定\\","}}]}',
      'data: {"choices":[{"delta":{"content":"\\"procedure\\":\\"过硫酸钾高压消解 30 min\\","}}]}',
      'data: {"choices":[{"delta":{"content":"\\"reagents\\":\\"过硫酸钾（40 g/L）\\"}"}},{"finish_reason":"stop"}]}',
      'data: [DONE]',
    ].join('\n');

    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } }),
    );

    const parsed = await structureExperimentTextWithAi('总磷实验文本', testSettings, {
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(parsed.title).toBe('水质总磷测定');
    expect(parsed.procedure).toBe('过硫酸钾高压消解 30 min');
    expect(parsed.reagentListText).toBe('过硫酸钾（40 g/L）');
  });
});
