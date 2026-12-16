import {
  AlertTriangle,
  ArrowRight,
  Atom,
  Check,
  CheckCircle2,
  ChevronDown,
  ClipboardCheck,
  Code2,
  Download,
  Eye,
  EyeOff,
  FileJson,
  Flame,
  FlaskConical,
  GitBranch,
  Info,
  Printer,
  RefreshCw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Siren,
  Skull,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import type {
  HazardTag,
  ReagentDisposition,
  SessionContext,
  WasteBucketSnapshot,
  WasteStream,
} from '../agent/types';
import { downloadMarkdown } from '../utils/exportReport';
import { prefersReducedMotion } from '../utils/spring';
import { HAZARD_LABELS, WASTE_CATEGORY_LABELS } from '../data/labels';
import { RiskBadge } from './ui';

const BASE_REPORT_SECTIONS = [
  { id: 'report-compatibility', label: '配伍禁忌' },
  { id: 'report-ppe', label: '个人防护' },
  { id: 'report-sop', label: '安全 SOP' },
  { id: 'report-emergency', label: '应急处置' },
  { id: 'report-waste', label: '危废分类' },
  { id: 'report-disposition', label: '试剂去向' },
  { id: 'report-checklist', label: '安全自查' },
] as const;

const DISPOSITION_META: Record<
  ReagentDisposition['destination'],
  { label: string; className: 'waste' | 'consumed' | 'unused' }
> = {
  waste_stream: { label: '进入废液桶', className: 'waste' },
  reacted_or_consumed: { label: '反应消耗', className: 'consumed' },
  not_used: { label: '未使用', className: 'unused' },
};

function WasteHazardIcon({ tags }: { tags: HazardTag[] }) {
  if (tags.some((t) => t === 'mercury' || t === 'cyanide' || t === 'hydrofluoric_acid')) {
    return <Skull size={20} />;
  }
  if (tags.includes('strong_oxidizer')) return <Flame size={20} />;
  if (tags.includes('chromium_vi')) return <Atom size={20} />;
  if (tags.some((t) => t === 'strong_acid' || t === 'concentrated_sulfuric_acid')) {
    return <FlaskConical size={20} />;
  }
  return <AlertTriangle size={20} />;
}

function DiffBucketCard({
  bucket,
}: {
  bucket: Pick<WasteBucketSnapshot, 'id' | 'category' | 'bucketLabel' | 'hazardTags'>;
}) {
  return (
    <div className="audit-diff-bucket">
      <strong>{bucket.bucketLabel}</strong>
      <p>{WASTE_CATEGORY_LABELS[bucket.category] ?? bucket.category}</p>
      {bucket.hazardTags.length > 0 && (
        <div className="hazard-tags">
          {bucket.hazardTags.map((tag) => (
            <span key={tag}>{HAZARD_LABELS[tag] ?? tag}</span>
          ))}
        </div>
      )}
    </div>
  );
}

export function ReportStage({
  session,
  onSave,
  saved,
}: {
  session: SessionContext;
  onSave: () => void;
  saved: boolean;
}) {
  const draft = session.draft!;
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const [traceOpen, setTraceOpen] = useState(false);
  const [traceVisible, setTraceVisible] = useState(false);
  const latestAudit = session.audit.history.at(-1);
  const checklistTotal = draft.checklist.length;
  const checklistRatio = checklistTotal > 0 ? checked.size / checklistTotal : 0;
  const checklistComplete = checklistTotal > 0 && checked.size === checklistTotal;

  const hasAuditJourney = session.audit.history.length > 1;
  const navSections = hasAuditJourney
    ? [{ id: 'report-audit-journey', label: '自修正记录' }, ...BASE_REPORT_SECTIONS]
    : BASE_REPORT_SECTIONS;

  const failedRounds = session.audit.history.filter((r) => !r.passed);
  const totalIntercepted = failedRounds.reduce((sum, r) => sum + r.issues.length, 0);
  const firstBlockedRound = failedRounds.find(
    (r) => r.wasteBucketsSnapshot && r.wasteBucketsSnapshot.length > 0,
  );
  const warningIssues = latestAudit?.local.issues.filter((i) => i.severity === 'warning') ?? [];
  const latestAiIssues = latestAudit?.ai.issues.length ?? 0;

  const auditSummaryText =
    session.audit.retryCount > 0 && !session.audit.requiresManualReview
      ? `拦截 ${totalIntercepted} 项 · 自动修正通过`
      : !session.audit.requiresManualReview
        ? warningIssues.length > 0
          ? `0 条阻断（${warningIssues.length} 项提示）· ${latestAiIssues} 条 AI 问题`
          : `0 条规则问题 · ${latestAiIssues} 条 AI 问题`
        : `${latestAudit?.local.issues.length ?? 0} 条规则问题 · ${latestAiIssues} 条 AI 问题`;

  const wasteStreamMap = new Map<string, WasteStream>(
    draft.wasteStreams.map((stream) => [stream.id, stream]),
  );

  const jumpToSection = (id: string) => {
    const el = document.getElementById(id);
    el?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
  };

  return (
    <div className="report-stage">
      <section className="report-hero card">
        <div className={`report-status-icon ${session.audit.requiresManualReview ? 'warning' : ''}`}>
          {session.audit.requiresManualReview ? <ShieldAlert size={30} /> : <ShieldCheck size={30} />}
        </div>
        <div className="report-heading">
          <div className="report-badges">
            <RiskBadge risk={draft.riskLevel} />
            <span className={`verified-badge ${session.audit.requiresManualReview ? 'warning' : ''}`}>
              {session.audit.requiresManualReview ? <AlertTriangle size={14} /> : <CheckCircle2 size={14} />}
              {session.audit.requiresManualReview ? '需人工复核' : '双重校验通过'}
            </span>
            <span className="revision-badge">
              生成 {draft.attempt} 版 · 重写 {session.audit.retryCount} 次
            </span>
          </div>
          <h1>{session.input.name}</h1>
          <p>实验安全与危废处置审查报告 · {new Date(session.updatedAt).toLocaleString('zh-CN')}</p>
        </div>
        <div className="report-actions">
          <button className="secondary" onClick={() => downloadMarkdown(session)}>
            <Download size={16} /> 导出 Markdown
          </button>
          <button className="secondary" onClick={onSave} disabled={saved}>
            <Save size={16} /> {saved ? '已保存' : '保存历史'}
          </button>
          <button className="secondary" onClick={() => window.print()}>
            <Printer size={16} /> 打印标签
          </button>
        </div>
      </section>

      {session.audit.requiresManualReview && (
        <div className="manual-review">
          <AlertTriangle size={21} />
          <div>
            <strong>已达到最大自动重写次数</strong>
            <p>以下方案仍可能存在未解决问题，必须由实验室安全负责人复核后方可使用。</p>
            {latestAudit && latestAudit.issues.length > 0 && (
              <ul>
                {latestAudit.issues.map((issue, i) => (
                  <li key={i}>{issue}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {!session.audit.requiresManualReview && warningIssues.length > 0 && (
        <div className="audit-warnings-banner no-print">
          <AlertTriangle size={20} />
          <div>
            <strong>安全提示（人工确认项）</strong>
            <p>方案已通过阻断级规则校验，以下提示项请在实验前由操作人员或安全负责人逐项确认：</p>
            <ul>
              {warningIssues.map((issue, idx) => (
                <li key={`${issue.ruleId}-${idx}`}>
                  <span className="audit-rule-tag">[{issue.ruleId}]</span>
                  <span>{issue.message}</span>
                  {issue.suggestion && <span> — {issue.suggestion}</span>}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      <div className="report-summary">
        <div>
          <span>初步风险</span>
          <strong>{session.parse?.riskReasons[0]}</strong>
        </div>
        <div>
          <span>已识别试剂</span>
          <strong>{session.parse?.reagents.length ?? 0} 种</strong>
        </div>
        <div>
          <span>危废收集类别</span>
          <strong>{draft.wasteStreams.length} 类</strong>
        </div>
        <div>
          <span>审核结果</span>
          <strong>{auditSummaryText}</strong>
        </div>
      </div>

      <nav className="report-nav no-print" aria-label="报告章节导航">
        {navSections.map((item) => (
          <button
            key={item.id}
            type="button"
            className="report-nav-pill"
            onClick={() => jumpToSection(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>

      {hasAuditJourney && (
        <section id="report-audit-journey" className="audit-journey card no-print">
          <div className="report-section-title">
            <span className="section-icon teal">
              {session.audit.requiresManualReview ? <RefreshCw size={20} /> : <ShieldCheck size={20} />}
            </span>
            <div>
              <h2>双重校验与自动修正记录</h2>
              <p>展示本地确定性规则与独立 AI 审核员拦截漏洞并自动重写的过程</p>
            </div>
            <span className="count-badge">
              共 {session.audit.history.length} 轮校验 · 重写 {session.audit.retryCount} 次
            </span>
          </div>

          <div className="audit-rounds">
            {session.audit.history.map((round) => {
              const statusLabel = round.passed
                ? '校验通过'
                : round.requiresManualReview
                  ? '达到重写上限'
                  : '拦截并重写';
              const hasIssues =
                round.local.issues.length > 0 ||
                round.ai.issues.length > 0 ||
                Boolean(round.aiSkippedOnLocalBlock);
              return (
                <div
                  className={`audit-round ${round.passed ? 'passed' : 'blocked'}`}
                  key={`${round.round}-${round.draftAttempt}`}
                >
                  <div className="audit-round-head">
                    <strong>
                      第 {round.round} 轮（草稿 v{round.draftAttempt}）
                    </strong>
                    <span className="audit-round-pill">{statusLabel}</span>
                  </div>
                  <ul className="audit-issue-list">
                    {round.local.issues.map((issue, idx) => (
                      <li key={`local-${issue.ruleId}-${idx}`}>
                        <span className="audit-rule-tag">[{issue.ruleId}]</span>
                        <span>{issue.message}</span>
                      </li>
                    ))}
                    {round.aiSkippedOnLocalBlock ? (
                      <li>
                        <span className="audit-rule-tag">[AI]</span>
                        <span>本地规则已阻断，跳过本轮 AI 复核并直接重写以提速</span>
                      </li>
                    ) : (
                      round.ai.issues.map((issue, idx) => (
                        <li key={`ai-${idx}`}>
                          <span className="audit-rule-tag">[AI]</span>
                          <span>{issue}</span>
                        </li>
                      ))
                    )}
                    {!hasIssues && round.passed && (
                      <li>本地确定性规则与独立 AI 审核员均校验通过，未发现阻断项。</li>
                    )}
                  </ul>
                </div>
              );
            })}
          </div>

          {firstBlockedRound?.wasteBucketsSnapshot &&
            firstBlockedRound.wasteBucketsSnapshot.length > 0 && (
              <div className="audit-diff-grid">
                <div className="audit-diff-col before">
                  <strong>修正前（第 {firstBlockedRound.draftAttempt} 版被拦截方案）</strong>
                  {firstBlockedRound.wasteBucketsSnapshot.map((bucket) => (
                    <DiffBucketCard key={bucket.id} bucket={bucket} />
                  ))}
                </div>
                <div className="audit-diff-col after">
                  <strong>
                    {session.audit.requiresManualReview
                      ? '当前方案（仍需人工复核）'
                      : '修正后（通过校验的最终方案）'}
                  </strong>
                  {draft.wasteStreams.map((stream) => (
                    <DiffBucketCard key={stream.id} bucket={stream} />
                  ))}
                </div>
              </div>
            )}
        </section>
      )}

      <section id="report-compatibility" className="report-section card">
        <div className="report-section-title">
          <span className="section-icon amber">
            <AlertTriangle size={20} />
          </span>
          <div>
            <h2>试剂配伍禁忌预警</h2>
            <p>严禁混合、混放或混倒的物质及其反应危害</p>
          </div>
          <span className="count-badge">{draft.compatibilityWarnings.length} 项</span>
        </div>
        <div className="warning-list">
          {draft.compatibilityWarnings.map((warning, wi) => (
            <article className={`compatibility-card ${warning.severity}`} key={`${warning.id}-${wi}`}>
              <div className="reagent-pair">
                {warning.reagents.map((reagent, index) => (
                  <span key={index}>
                    {index > 0 && <b>＋</b>}
                    <strong>{reagent}</strong>
                  </span>
                ))}
              </div>
              <div className="warning-body">
                <strong>{warning.hazard}</strong>
                <p>{warning.reaction}</p>
                <span>
                  <ShieldCheck size={14} /> {warning.prevention}
                </span>
              </div>
            </article>
          ))}
        </div>
      </section>

      <section id="report-ppe" className="report-section card">
        <div className="report-section-title">
          <span className="section-icon teal">
            <ShieldCheck size={20} />
          </span>
          <div>
            <h2>实验前个人防护与通风</h2>
            <p>进入实验室前确认防护装备和工程控制</p>
          </div>
        </div>
        <div className="ppe-grid">
          {draft.ppe.requiredPpe.map((item, i) => (
            <div className="ppe-card" key={i}>
              <strong>{item.item}</strong>
              <span>{item.specification}</span>
              <p>{item.reason}</p>
            </div>
          ))}
        </div>
        <div className="ventilation">
          <FlaskConical size={19} />
          <div>
            <strong>通风与工程控制</strong>
            <p>{draft.ppe.ventilation}</p>
            {draft.ppe.additionalControls.map((control, i) => (
              <span key={i}>{control}</span>
            ))}
          </div>
        </div>
      </section>

      <section id="report-sop" className="report-section card">
        <div className="report-section-title">
          <span className="section-icon teal">
            <ClipboardCheck size={20} />
          </span>
          <div>
            <h2>分步安全操作规范（SOP）</h2>
            <p>按顺序执行，遇到异常立即停止并报告</p>
          </div>
        </div>
        <ol className="sop-list">
          {draft.sop.map((step) => (
            <li key={step.order}>
              <span className="sop-number">{String(step.order).padStart(2, '0')}</span>
              <div>
                <h3>{step.title}</h3>
                {step.actions.map((action, i) => (
                  <p key={i}>{action}</p>
                ))}
                <div className="safety-note">
                  {step.safetyNotes.map((note, i) => (
                    <span key={i}>
                      <AlertTriangle size={13} />
                      {note}
                    </span>
                  ))}
                </div>
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section id="report-emergency" className="report-section card">
        <div className="report-section-title">
          <span className="section-icon red">
            <Siren size={20} />
          </span>
          <div>
            <h2>应急处置措施</h2>
            <p>以人员安全为先，及时报告并联系专业人员</p>
          </div>
        </div>
        <div className="emergency-grid">
          {draft.emergencyProcedures.map((emergency, ei) => (
            <article key={ei}>
              <h3>{emergency.scenario}</h3>
              <ol>
                {emergency.immediateActions.map((action, i) => (
                  <li key={i}>{action}</li>
                ))}
              </ol>
            </article>
          ))}
        </div>
      </section>

      <section id="report-waste" className="report-section card">
        <div className="report-section-title">
          <span className="section-icon teal">
            <Trash2 size={20} />
          </span>
          <div>
            <h2>实验后危废分类收集</h2>
            <p>按学校实际标签与管理要求核对后入桶</p>
          </div>
          <span className="count-badge">{draft.wasteStreams.length} 类</span>
        </div>
        <div className="waste-list">
          {draft.wasteStreams.map((waste) => (
            <article className="waste-label" key={waste.id}>
              <div className="waste-label-top">
                <span>实验室危险废物 · HAZARDOUS WASTE</span>
                <WasteHazardIcon tags={waste.hazardTags} />
              </div>
              <span className="waste-category-pill">
                {WASTE_CATEGORY_LABELS[waste.category] ?? waste.category}
              </span>
              <h3>{waste.bucketLabel}</h3>
              <div className="hazard-tags">
                {waste.hazardTags.map((tag) => (
                  <span key={tag}>{HAZARD_LABELS[tag] ?? tag}</span>
                ))}
              </div>
              <dl>
                <div>
                  <dt>来源实验</dt>
                  <dd>{session.input.name}</dd>
                </div>
                <div>
                  <dt>主要成分</dt>
                  <dd>{waste.mainComponents.join('、')}</dd>
                </div>
                <div>
                  <dt>容器要求</dt>
                  <dd>{waste.containerSpec}</dd>
                </div>
                <div>
                  <dt>贮存要求</dt>
                  <dd>{waste.storageNotes}</dd>
                </div>
              </dl>
              <div className="forbidden">
                <strong>严禁混入</strong>
                <p>{waste.forbiddenItems.join('、')}</p>
              </div>
              <div className="waste-label-foot">
                <span>满 3/4 即封盖</span>
                <div className="waste-label-signoff">
                  <span>产生日期：____/____/____</span>
                  <span>责任人：__________</span>
                </div>
              </div>
            </article>
          ))}
        </div>
      </section>

      <section id="report-disposition" className="report-section card no-print">
        <div className="report-section-title">
          <span className="section-icon teal">
            <GitBranch size={20} />
          </span>
          <div>
            <h2>试剂去向溯源</h2>
            <p>逐一追踪拟用试剂去向，防止高危试剂漏桶</p>
          </div>
          <span className="count-badge">{draft.reagentDisposition.length} 项</span>
        </div>
        <div className="disposition-list">
          {draft.reagentDisposition.map((item, idx) => {
            const meta = DISPOSITION_META[item.destination];
            const linkedStream = item.wasteStreamId
              ? wasteStreamMap.get(item.wasteStreamId)
              : undefined;
            return (
              <div className="disposition-row" key={`${item.reagentName}-${idx}`}>
                <strong>{item.reagentName}</strong>
                <ArrowRight size={15} aria-hidden="true" />
                <div>
                  <span className={`disposition-badge ${meta.className}`}>{meta.label}</span>
                  {linkedStream && <span> {linkedStream.bucketLabel}</span>}
                </div>
                <p>{item.note}</p>
              </div>
            );
          })}
        </div>
      </section>

      <section id="report-checklist" className="report-section card no-print">
        <div className="report-section-title">
          <span className="section-icon teal">
            <CheckCircle2 size={20} />
          </span>
          <div>
            <h2>实验前安全自查</h2>
            <p>逐项勾选，未完成前不要开始实验</p>
          </div>
          <span className={`count-badge${checklistComplete ? ' complete' : ''}`}>
            {checklistComplete ? '已全部确认' : `${checked.size} / ${checklistTotal}`}
          </span>
        </div>
        <div className="checklist-progress" aria-hidden="true">
          <span
            className={`checklist-progress-fill${checklistComplete ? ' complete' : ''}`}
            style={{ transform: `scaleX(${checklistRatio})` }}
          />
        </div>
        <div className="checklist">
          {draft.checklist.map((item, index) => (
            <label className={checked.has(index) ? 'checked' : ''} key={index}>
              <input
                type="checkbox"
                checked={checked.has(index)}
                onChange={() =>
                  setChecked((current) => {
                    const next = new Set(current);
                    if (next.has(index)) next.delete(index);
                    else next.add(index);
                    return next;
                  })
                }
              />
              <span className="custom-check">{checked.has(index) && <Check size={14} />}</span>
              <span>{item}</span>
            </label>
          ))}
        </div>
      </section>

      <section className="trace-panel card no-print">
        <button
          className="trace-toggle"
          type="button"
          aria-expanded={traceOpen}
          onClick={() => setTraceOpen(!traceOpen)}
        >
          <FileJson size={19} />
          <span>
            <strong>Agent 状态流转与校验日志</strong>
            <small>{session.trace.length} 条事件 · JSON Trace</small>
          </span>
          <ChevronDown className={traceOpen ? 'rotated' : ''} size={18} />
        </button>
        <div className="trace-collapse" data-open={traceOpen ? 'true' : 'false'}>
          <div className="trace-collapse-inner">
            <div className="trace-content">
              <div className="trace-toolbar">
                <span>
                  <Code2 size={15} /> 不含 API Key 或请求头
                </span>
                <button type="button" onClick={() => setTraceVisible(!traceVisible)}>
                  {traceVisible ? <EyeOff size={15} /> : <Eye size={15} />}
                  {traceVisible ? '隐藏 JSON' : '查看 JSON'}
                </button>
              </div>
              <div className="trace-list">
                {session.trace.map((event) => (
                  <div key={event.id}>
                    <span className="trace-time">
                      {new Date(event.at).toLocaleTimeString('zh-CN')}
                    </span>
                    <span className="trace-type">{event.type}</span>
                    <p>{event.message}</p>
                  </div>
                ))}
              </div>
              {traceVisible && <pre>{JSON.stringify(session.trace, null, 2)}</pre>}
            </div>
          </div>
        </div>
      </section>

      <div className="disclaimer">
        <Info size={16} />
        <p>
          本报告由 AI 与规则引擎生成，仅作实验安全辅助审查，不替代学校 EHS 审批、SDS
          或实验室安全负责人的专业判断。废液分类以学校现行制度为准。
        </p>
      </div>
    </div>
  );
}
