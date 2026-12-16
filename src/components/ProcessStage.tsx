import {
  Bot,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Cpu,
  FileCheck2,
  LoaderCircle,
  RefreshCw,
  ScanSearch,
  ShieldCheck,
  TriangleAlert,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { MAX_REWRITES } from '../agent/useWorkflow';
import type { LlmStreamProgress, LocalAuditResult, SessionContext } from '../agent/types';
import { ErrorPanel } from './ErrorPanel';

export interface ProcessStageProps {
  session: SessionContext;
  onRetry: () => void;
  streamProgress?: LlmStreamProgress | null;
  stepStartedAt?: number | null;
  pendingLocalAudit?: LocalAuditResult | null;
  onCancel?: () => void;
}

function getStreamPhaseText(progress: LlmStreamProgress): string {
  if (progress.phase === 'connecting') return '正在连接模型…';
  if (progress.phase === 'thinking') return `模型推理思考中（已接收 ${progress.reasoningChars} 字）`;
  return `正在流式输出方案（已接收 ${progress.contentChars} 字）`;
}

export function ProcessStage({
  session,
  onRetry,
  streamProgress,
  stepStartedAt,
  pendingLocalAudit,
  onCancel,
}: ProcessStageProps) {
  const state = session.workflow.state;
  const isRunning = session.workflow.status === 'running';
  const parse = state === 'PARSE';
  const audit = state === 'AUDIT';
  const retrying = session.audit.retryCount > 0 && state === 'GENERATE';
  const previous = session.audit.history.at(-1);

  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!isRunning || stepStartedAt == null) return;
    setNow(Date.now());
    const intervalId = window.setInterval(() => {
      setNow(Date.now());
    }, 100);
    return () => window.clearInterval(intervalId);
  }, [isRunning, stepStartedAt]);

  const elapsedLabel = isRunning && stepStartedAt != null
    ? `${Math.max(0, (now - stepStartedAt) / 1000).toFixed(1)}s`
    : null;

  const title = parse
    ? '正在解析实验信息与风险初筛'
    : retrying
      ? `自动修正安全方案 · 第 ${session.audit.retryCount} 次`
      : audit
        ? '正在进行双重安全校验'
        : '正在编制安全审查方案';

  const subtitle = parse
    ? '提取试剂清单、危险标签与操作条件，判断是否存在安全信息盲区'
    : retrying
      ? '已拦截潜在安全漏洞，修正指令已注入上下文'
      : audit
        ? '本地确定性规则与独立 AI 审核员正在交叉复核'
        : '整合实验条件与追问信息，生成 SOP 和危废分类方案';

  const showTelemetry = isRunning && (Boolean(streamProgress) || stepStartedAt != null);
  const phaseText = streamProgress
    ? getStreamPhaseText(streamProgress)
    : parse
      ? '正在解析实验信息…'
      : audit
        ? '正在执行双重安全校验…'
        : retrying
          ? '正在重新编制安全方案…'
          : '正在编制安全方案…';

  // Local deterministic rule card state
  const localPassed = Boolean(audit && pendingLocalAudit?.passed);
  const localBlocked = Boolean(audit && pendingLocalAudit && !pendingLocalAudit.passed);
  const localWarningCount = pendingLocalAudit
    ? pendingLocalAudit.issues.filter((issue) => issue.severity === 'warning').length
    : 0;
  const localBlockerCount = pendingLocalAudit
    ? pendingLocalAudit.issues.filter((issue) => issue.severity === 'blocker').length || pendingLocalAudit.issues.length
    : 0;

  const localCardClass = localPassed
    ? 'audit-card passed'
    : localBlocked
      ? 'audit-card blocked'
      : audit && isRunning
        ? 'audit-card active'
        : 'audit-card';

  const localCardText = localPassed
    ? localWarningCount > 0
      ? `本地确定性规则校验通过（0 项阻断，${localWarningCount} 项提醒）`
      : '本地确定性规则校验通过（0 项阻断）'
    : localBlocked
      ? `本地规则拦截 ${localBlockerCount} 项必改问题`
      : audit
        ? '扫描配伍禁忌、专项收集及遗漏项'
        : parse
          ? '等待解析与方案生成'
          : '等待草稿生成';

  const localCardStatus = localPassed
    ? <CheckCircle2 size={18} aria-hidden="true" />
    : localBlocked
      ? <TriangleAlert size={18} aria-hidden="true" />
      : audit && isRunning
        ? <LoaderCircle className="spin" size={18} aria-hidden="true" />
        : <span className="waiting-dot" />;

  // Independent AI auditor card state
  const currentAuditFinished = Boolean(
    audit && previous && session.draft && previous.draftAttempt === session.draft.attempt,
  );
  const aiStreaming = Boolean(audit && isRunning && streamProgress?.node === 'audit');

  let aiCardClass = 'audit-card';
  let aiCardText = parse ? '等待解析与方案生成' : '等待草稿生成';
  let aiCardStatus = <span className="waiting-dot" />;

  if (aiStreaming && streamProgress) {
    aiCardClass = 'audit-card active';
    aiCardText = streamProgress.phase === 'connecting'
      ? '正在连接独立 AI 审核员…'
      : streamProgress.phase === 'thinking'
        ? `独立 AI 审核推理中（已接收 ${streamProgress.reasoningChars} 字）`
        : `独立 AI 审核复核中（已接收 ${streamProgress.contentChars} 字）`;
    aiCardStatus = <LoaderCircle className="spin" size={18} aria-hidden="true" />;
  } else if (audit && currentAuditFinished && previous && !previous.aiSkippedOnLocalBlock) {
    if (previous.ai.passed) {
      aiCardClass = 'audit-card passed';
      aiCardText = '独立 AI 安全审核员复核通过';
      aiCardStatus = <CheckCircle2 size={18} aria-hidden="true" />;
    } else {
      aiCardClass = 'audit-card blocked';
      aiCardText = `AI 审核发现 ${previous.ai.issues.length} 项问题，准备自动修正`;
      aiCardStatus = <TriangleAlert size={18} aria-hidden="true" />;
    }
  } else if (
    audit && (Boolean(previous?.aiSkippedOnLocalBlock) || (localBlocked && session.audit.retryCount < MAX_REWRITES))
  ) {
    aiCardClass = 'audit-card';
    aiCardText = '本地已阻断，跳过以加速修正';
    aiCardStatus = <span className="waiting-dot" />;
  } else if (audit && !isRunning && session.workflow.error) {
    aiCardClass = 'audit-card blocked';
    aiCardText = 'AI 审核请求中断，可点击下方重试';
    aiCardStatus = <TriangleAlert size={18} aria-hidden="true" />;
  } else if (audit) {
    aiCardClass = isRunning ? 'audit-card active' : 'audit-card';
    aiCardText = '对照原始试剂清单复核方案';
    aiCardStatus = isRunning
      ? <LoaderCircle className="spin" size={18} aria-hidden="true" />
      : <span className="waiting-dot" />;
  }

  return <div className="process-stage card">
    <div className={`process-visual ${audit ? 'audit' : ''}`}><span className="orbit" /><span className="process-logo">{parse ? <ScanSearch size={36} /> : audit ? <ShieldCheck size={36} /> : <Cpu size={36} />}</span></div>
    <span className="eyebrow">AGENT WORKFLOW · {state}</span>
    <h2>{title}</h2>
    <p>{subtitle}</p>
    {showTelemetry && (
      <div className="stream-telemetry" role="status" aria-live="polite">
        <div className="stream-telemetry-row">
          <span className="stream-phase">
            <LoaderCircle className="spin" size={14} aria-hidden="true" />
            {phaseText}
          </span>
          {elapsedLabel && <span className="stream-timer">{elapsedLabel}</span>}
        </div>
        {streamProgress && streamProgress.detectedSections.length > 0 && (
          <div className="stream-sections" aria-label="已生成模块">
            {streamProgress.detectedSections.map((section) => (
              <span className="stream-section-chip" key={section}>
                <Check size={12} aria-hidden="true" />
                {section}
              </span>
            ))}
          </div>
        )}
      </div>
    )}
    {retrying && previous && <div className="rewrite-notice"><TriangleAlert size={19} /><div><strong>发现 {previous.issues.length} 项待修正问题</strong>{previous.issues.slice(0, 3).map((issue) => <p key={issue}>{issue}</p>)}</div></div>}
    <div className="audit-grid">
      <div className={localCardClass}>
        <span><ClipboardCheck size={21} /></span>
        <div><strong>本地规则引擎</strong><p>{localCardText}</p></div>
        {localCardStatus}
      </div>
      <div className={aiCardClass}>
        <span><Bot size={21} /></span>
        <div><strong>独立 AI 审核员</strong><p>{aiCardText}</p></div>
        {aiCardStatus}
      </div>
    </div>
    {parse && <div className="generation-steps"><span><Check size={14} /> 提取试剂与 CAS</span><span><RefreshCw size={14} /> 识别操作条件与初筛风险</span><span><FileCheck2 size={14} /> 判断是否需要追问</span></div>}
    {!parse && !audit && <div className="generation-steps"><span><Check size={14} /> 合并会话上下文</span><span><RefreshCw size={14} /> 识别配伍与操作风险</span><span><FileCheck2 size={14} /> 划分危废收集类别</span></div>}
    {isRunning && onCancel && (
      <button type="button" className="process-cancel" onClick={onCancel}>
        <X size={14} aria-hidden="true" />
        取消审查
      </button>
    )}
    {session.workflow.error && <ErrorPanel error={session.workflow.error} onRetry={onRetry} />}
    <small className="process-footnote">校验失败时将自动重写，最多 {MAX_REWRITES} 次；超过限制后标记人工复核</small>
  </div>;
}
