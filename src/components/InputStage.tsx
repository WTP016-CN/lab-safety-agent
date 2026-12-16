import { ArrowRight, Beaker, CheckCircle2, CircleAlert, FileText, FileUp, FlaskConical, Loader2, Mountain, Radar, RefreshCw, Settings2, ShieldCheck, Trash2, TriangleAlert, Waves } from 'lucide-react';
import { useMemo, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { isValidChatCompletionsUrl } from '../agent/llmClient';
import { HAZARD_LABELS } from '../data/labels';
import { PRESETS } from '../data/presets';
import { previewReagentInput } from '../rules/safetyRules';
import type { ExperimentInput, ModelSettings } from '../agent/types';
import type { PdfExtractResult } from '../utils/pdfExtract';
import { loadMockMode, loadSettings } from '../utils/storage';

const presetIcons = { flask: FlaskConical, mountain: Mountain, waves: Waves };

const EMPTY_INPUT: ExperimentInput = { name: '', procedure: '', reagentListText: '' };

type PdfStatus =
  | { state: 'loading'; message: string }
  | { state: 'success'; message: string; detail: string }
  | { state: 'error'; message: string; detail?: string };

interface InputStageProps {
  onStart: (input: ExperimentInput) => void;
  disabled: boolean;
  settings?: ModelSettings;
  mockMode?: boolean;
  input?: ExperimentInput;
  onInput?: (input: ExperimentInput) => void;
  onOpenSettings?: () => void;
}

export function InputStage({ onStart, disabled, settings, mockMode, input, onInput, onOpenSettings }: InputStageProps) {
  const [internalInput, setInternalInput] = useState<ExperimentInput>(EMPTY_INPUT);
  const [presetId, setPresetId] = useState<string>();
  const [pdfStatus, setPdfStatus] = useState<PdfStatus | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const lastFileRef = useRef<File | null>(null);
  const controlled = input !== undefined && onInput !== undefined;
  const currentInput = controlled && input ? input : internalInput;
  const inputRef = useRef(currentInput);
  inputRef.current = currentInput;

  const effectiveSettings = settings ?? loadSettings();
  const effectiveMockMode = mockMode ?? storedMockMode();
  const aiPdfReady =
    !effectiveMockMode &&
    isValidChatCompletionsUrl(effectiveSettings.baseUrl) &&
    Boolean(effectiveSettings.apiKey.trim()) &&
    Boolean(effectiveSettings.model.trim());
  const pdfLoading = pdfStatus?.state === 'loading';
  const filledCount = [currentInput.name, currentInput.procedure, currentInput.reagentListText].filter(
    (value) => value.trim().length > 0,
  ).length;
  const valid = filledCount === 3;
  const precheck = useMemo(
    () => previewReagentInput(currentInput.reagentListText),
    [currentInput.reagentListText],
  );

  const updateInput = (next: ExperimentInput) => {
    setInternalInput(next);
    onInput?.(next);
  };

  const clearForm = () => {
    updateInput(EMPTY_INPUT);
    setPresetId(undefined);
    setPdfStatus(null);
    lastFileRef.current = null;
  };

  const importPdf = async (file: File) => {
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
      setPdfStatus({ state: 'error', message: '请选择 PDF 文件。' });
      return;
    }

    lastFileRef.current = file;
    setPdfStatus({ state: 'loading', message: '正在读取 PDF…' });
    try {
      const { applyPdfExtraction, extractPdfContent } = await import('../utils/pdfExtract');
      const result = await extractPdfContent(file, {
        settings: effectiveSettings,
        useAi: aiPdfReady,
        onProgress: (message) => setPdfStatus({ state: 'loading', message }),
      });
      const base = inputRef.current;
      updateInput(applyPdfExtraction(base, result));
      lastFileRef.current = null;
      setPdfStatus({
        state: 'success',
        message: `已识别 ${result.pageCount} 页 · ${describeResult(result)}`,
        detail: describeSuccess(base, result),
      });
    } catch (error) {
      setPdfStatus({
        state: 'error',
        message: error instanceof Error && /[\u4e00-\u9fa5]/.test(error.message)
          ? error.message
          : 'PDF 识别失败，请重试或更换文件。',
        detail: readErrorDetail(error),
      });
    }
  };

  const onFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (file) void importPdf(file);
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (pdfLoading || disabled) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (!isDragOver) setIsDragOver(true);
  };

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setIsDragOver(false);
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragOver(false);
    if (pdfLoading || disabled) return;
    const file = event.dataTransfer.files?.[0];
    if (file) void importPdf(file);
  };

  const retryImport = () => {
    const file = lastFileRef.current;
    if (file) void importPdf(file);
  };

  return (
    <div className="input-stage">
      <section className="hero">
        <span className="eyebrow"><ShieldCheck size={14} /> AI AGENT · 双重安全校验</span>
        <h1>让每一步实验，<br /><span>都有清晰的安全依据。</span></h1>
        <p>从试剂解析到危废入桶，由多步 Agent 识别风险、主动追问，并通过本地规则与独立 AI 交叉校验。</p>
      </section>
      <section className="presets" aria-label="内置实验用例">
        <div className="section-heading"><span>快速体验</span><small>选择一个经典环工实验，一键填入</small></div>
        <div className="preset-grid">
          {PRESETS.map((preset, index) => {
            const Icon = presetIcons[preset.icon as keyof typeof presetIcons];
            return <button className={`preset ${presetId === preset.id ? 'selected' : ''}`} key={preset.id} onClick={() => { updateInput({ name: preset.name, procedure: preset.procedure, reagentListText: preset.reagentListText }); setPresetId(preset.id); }}>
              <span className="preset-top"><span className="preset-icon"><Icon size={20} /></span><span className="preset-number">0{index + 1}</span></span>
              <strong>{preset.label}</strong><small>{preset.path}</small>
              <span className="preset-action">填入此用例 <ArrowRight size={14} /></span>
            </button>;
          })}
        </div>
      </section>
      <form className="card experiment-form" onSubmit={(event) => { event.preventDefault(); if (valid) onStart(currentInput); }}>
        <div className="form-heading">
          <span className="form-icon"><Beaker size={20} /></span>
          <div><h2>新建安全审查</h2><p>请提供真实、完整的实验信息</p></div>
          <span className={`required-note${valid ? ' ready' : ''}`}>{valid ? '信息已就绪' : `已填 ${filledCount} / 3 项必填`}</span>
        </div>
        <div className={`pdf-import${isDragOver ? ' is-drag-over' : ''}`} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
          <div className="pdf-import-head">
            <span className="pdf-import-icon"><FileUp size={19} /></span>
            <div className="pdf-import-copy">
              <strong>上传或拖入实验教材 PDF</strong>
              <p>
                {aiPdfReady
                  ? 'AI 自动识别教材中的实验名称、实验步骤与拟用试剂，并自动填入下方表单。'
                  : '文本型 PDF 将在本地提取并尝试分段填入；关闭离线演示并配置模型后可启用 AI 智能语义拆分与扫描件识别。'}
              </p>
            </div>
            <label className={`secondary pdf-upload-button${pdfLoading || disabled ? ' disabled' : ''}`}>
              {pdfLoading ? <Loader2 size={15} className="spin" /> : <FileUp size={15} />}
              {pdfLoading ? '识别中…' : '选择 PDF'}
              <input type="file" accept="application/pdf,.pdf" onChange={onFileChange} disabled={pdfLoading || disabled} />
            </label>
          </div>
          <div className="pdf-import-note">
            <span>
              {aiPdfReady
                ? '已启用 AI 智能结构化解析（支持文本型与扫描件）。PDF 与图片只在本机浏览器处理，或发送给你配置的模型，不会持久化保存。'
                : '当前为本地文本分段模式（扫描件需配置支持视觉输入的 AI 模型）。PDF 仅在浏览器本机读取，不会持久化保存。'}
            </span>
            {!aiPdfReady && onOpenSettings && (
              <button type="button" className="pdf-config-link" onClick={onOpenSettings}>
                <Settings2 size={13} /> 去配置模型
              </button>
            )}
          </div>
          {pdfStatus?.state === 'loading' && <div className="pdf-import-status loading" role="status" aria-live="polite"><Loader2 size={16} className="spin" /><div><strong>正在识别 PDF</strong><p>{pdfStatus.message}</p></div></div>}
          {pdfStatus?.state === 'success' && <div className="pdf-import-status success" role="status"><CheckCircle2 size={16} /><div><strong>{pdfStatus.message}</strong><p>{pdfStatus.detail}</p></div></div>}
          {pdfStatus?.state === 'error' && <div className="error-panel pdf-error" role="alert"><CircleAlert size={22} /><div className="error-panel-body"><strong>{pdfStatus.message}</strong><p>可以重试识别，或先手动填写表单。</p>{pdfStatus.detail && <details><summary>技术详情</summary><code>{pdfStatus.detail}</code></details>}<button type="button" className="secondary" onClick={retryImport}><RefreshCw size={16} /> 重试识别</button></div></div>}
        </div>
        <label className="field"><span>实验名称 <b>*</b></span><input value={currentInput.name} onChange={(e) => updateInput({ ...currentInput, name: e.target.value })} placeholder="例如：重铬酸钾法测定水样 COD" /></label>
        <label className="field"><span>实验步骤 <b>*</b></span><textarea rows={5} value={currentInput.procedure} onChange={(e) => updateInput({ ...currentInput, procedure: e.target.value })} placeholder="描述操作流程，包括加热、消解、温度、时间和废液处理方式…" /></label>
        <label className="field"><span>拟用试剂清单 <b>*</b><small>每行一种，建议注明浓度、用量及 CAS</small></span><textarea rows={5} value={currentInput.reagentListText} onChange={(e) => updateInput({ ...currentInput, reagentListText: e.target.value })} placeholder={'重铬酸钾（0.25 mol/L，10.0 mL）\n浓硫酸（98%，约 30 mL）'} /></label>
        {precheck.items.length > 0 && (
          <div className="precheck-panel" role="region" aria-label="本地规则即时预检">
            <div className="precheck-head">
              <Radar size={15} />
              <span>本地规则即时预检</span>
              <span className="precheck-badge">
                {precheck.alerts.length > 0
                  ? `已识别 ${precheck.knownCount}/${precheck.items.length} 种 · ${precheck.alerts.length} 项预警`
                  : `已识别 ${precheck.knownCount} 种`}
              </span>
            </div>
            <div className="precheck-chips">
              {precheck.items.map((item, index) => {
                const tagLabels = [...new Set(item.tags.map((tag) => HAZARD_LABELS[tag]))].slice(0, 2);
                const chipClass = [
                  'precheck-chip',
                  item.dangerous ? 'danger' : '',
                  !item.known ? 'unknown' : '',
                ].filter(Boolean).join(' ');
                const tagSummary = !item.known
                  ? (tagLabels.length > 0 ? `${tagLabels.join(' / ')} · 待查SDS` : '未收录·待查SDS')
                  : (tagLabels.length > 0 ? tagLabels.join(' / ') : '常规');
                return (
                  <span className={chipClass} key={`${item.name}-${index}`}>
                    <span>{item.name}</span>
                    <span className="precheck-chip-tags">{tagSummary}</span>
                    {item.cas && <span className="precheck-chip-cas">CAS {item.cas}</span>}
                  </span>
                );
              })}
            </div>
            {precheck.alerts.length > 0 && (
              <div className="precheck-alerts">
                {precheck.alerts.map((alert) => (
                  <div
                    className={`precheck-alert ${alert.severity}`}
                    key={alert.id}
                    role={alert.severity === 'blocker' ? 'alert' : 'status'}
                  >
                    {alert.severity === 'blocker' ? <CircleAlert size={15} /> : <TriangleAlert size={15} />}
                    <div>
                      <strong>{alert.title}</strong>：{alert.detail}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="form-footer">
          <span><FileText size={15} /> AI 可能追问强酸浓度、加热方式及试剂规模</span>
          <div className="form-footer-actions">
            {filledCount > 0 && !disabled && !pdfLoading && (
              <button type="button" className="secondary clear-form-button" onClick={clearForm}>
                <Trash2 size={15} /> 清空表单
              </button>
            )}
            <button className="primary" type="submit" disabled={!valid || disabled || pdfLoading}>开始智能审查 <ArrowRight size={18} /></button>
          </div>
        </div>
      </form>
    </div>
  );
}

function storedMockMode(): boolean {
  try {
    return loadMockMode();
  } catch {
    return true;
  }
}

function describeResult(result: PdfExtractResult): string {
  if (result.mode === 'vision') {
    return result.visionPageCount < result.pageCount
      ? `AI 视觉识别与智能分段（前 ${result.visionPageCount} 页）`
      : 'AI 视觉识别与智能分段';
  }
  if (result.mode === 'mixed') {
    return result.aiStructured ? '文本层 + 视觉页 · AI 智能分段' : '文本层 + 扫描页识别';
  }
  return result.aiStructured ? 'AI 智能分段' : '本地文本分段';
}

function describeSuccess(input: ExperimentInput, result: PdfExtractResult): string {
  const filledFields: string[] = [];
  if (!input.name.trim() && result.title.trim()) filledFields.push('实验名称');
  if (result.procedure.trim()) filledFields.push('实验步骤');
  if (result.reagentListText.trim()) filledFields.push('拟用试剂清单');

  const notes: string[] = [];
  if (filledFields.length > 0) {
    notes.push(`已自动填入${filledFields.join('、')}`);
  } else {
    notes.push('未识别到可自动填入的有效内容，请手动填写');
  }
  if (input.name.trim()) notes.push('保留了已有实验名称');
  else if (!result.title.trim()) notes.push('未识别到实验名称，请手动补充');
  if (result.procedure.trim() && !result.reagentListText.trim()) {
    notes.push('未能自动拆分出独立的试剂清单，请核对补充');
  }
  if (result.mode === 'vision' && result.visionPageCount < result.pageCount) {
    notes.push(`扫描版共 ${result.pageCount} 页，当前识别前 ${result.visionPageCount} 页`);
  }
  if (result.warning) notes.push(result.warning);
  return `${notes.join('；')}。请核对无误后开始审查。`;
}

function readErrorDetail(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'detail' in error) {
    const detail = (error as { detail?: unknown }).detail;
    return typeof detail === 'string' ? detail : undefined;
  }
  return undefined;
}
