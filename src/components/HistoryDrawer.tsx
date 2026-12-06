import { Clock3, FileText, Trash2, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { SavedReview } from '../utils/storage';
import {
  SPRING_PRESETS,
  VelocityTracker,
  createSpringDriver,
  prefersReducedMotion,
  project,
  rubberband,
  type SpringDriver,
} from '../utils/spring';
import { RiskBadge } from './ui';

interface HistoryDrawerProps {
  open: boolean;
  history: SavedReview[];
  onClose: () => void;
  onOpen: (review: SavedReview) => void;
  onDelete: (id: string) => void;
  onProgressChange?: (progress: number) => void;
}

const DRAG_THRESHOLD_PX = 10;

export function HistoryDrawer({ open, history, onClose, onOpen, onDelete, onProgressChange }: HistoryDrawerProps) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) {
    setMounted(true);
  }

  const backdropRef = useRef<HTMLDivElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const driverRef = useRef<SpringDriver | null>(null);
  const onProgressRef = useRef(onProgressChange);
  onProgressRef.current = onProgressChange;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const dismissHandledRef = useRef(false);
  const reducedTimerRef = useRef<number | null>(null);
  const prevOpenRef = useRef(false);
  const lastDragEndRef = useRef(0);

  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    anchorClientX: number;
    baseDrawerX: number;
    intent: 'pending' | 'horizontal' | 'vertical';
    pausedAnimation: boolean;
    tracker: VelocityTracker;
  }>({
    active: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    anchorClientX: 0,
    baseDrawerX: 0,
    intent: 'pending',
    pausedAnimation: false,
    tracker: new VelocityTracker(),
  });

  const getDrawerWidth = () => Math.max(drawerRef.current?.offsetWidth || 390, 260);

  const applyPresentation = (x: number, settled: boolean) => {
    const drawer = drawerRef.current;
    const backdrop = backdropRef.current;
    const width = getDrawerWidth();
    const progress = Math.max(0, Math.min(1, 1 - x / width));

    if (drawer) {
      if (settled && Math.abs(x) < 0.1 && !dragRef.current.active) {
        drawer.style.transform = '';
      } else {
        drawer.style.transform = `translate3d(${x.toFixed(2)}px, 0, 0)`;
      }
    }
    if (backdrop) {
      backdrop.style.opacity = progress.toFixed(4);
    }
    onProgressRef.current?.(progress);
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  useLayoutEffect(() => {
    if (!mounted) {
      driverRef.current?.destroy();
      driverRef.current = null;
      prevOpenRef.current = false;
      return;
    }

    if (reducedTimerRef.current !== null) {
      window.clearTimeout(reducedTimerRef.current);
      reducedTimerRef.current = null;
    }

    const reduced = prefersReducedMotion();
    const width = getDrawerWidth();

    if (reduced) {
      driverRef.current?.destroy();
      driverRef.current = null;
      const backdrop = backdropRef.current;
      const drawer = drawerRef.current;
      if (drawer) drawer.style.transform = '';
      if (open) {
        if (backdrop) {
          backdrop.style.opacity = prevOpenRef.current ? '1' : '0';
          void backdrop.offsetWidth;
          backdrop.style.opacity = '1';
        }
        onProgressRef.current?.(1);
      } else {
        if (backdrop) backdrop.style.opacity = '0';
        onProgressRef.current?.(0);
        reducedTimerRef.current = window.setTimeout(() => {
          reducedTimerRef.current = null;
          setMounted(false);
        }, 180);
      }
      prevOpenRef.current = open;
      return;
    }

    if (!driverRef.current) {
      driverRef.current = createSpringDriver(open ? width : 0, (x, _velocity, settled) => {
        applyPresentation(x, settled);
      });
      if (open) {
        driverRef.current.setImmediate(width);
      }
    }

    const driver = driverRef.current;

    if (open) {
      dismissHandledRef.current = false;
      driver.animateTo(0, { config: SPRING_PRESETS.sheet });
    } else if (dismissHandledRef.current) {
      dismissHandledRef.current = false;
    } else {
      driver.animateTo(width, {
        config: { damping: 1.0, response: 0.30, restDelta: 0.5, restSpeed: 1 },
        onComplete: () => {
          onProgressRef.current?.(0);
          setMounted(false);
        },
      });
    }

    prevOpenRef.current = open;
  }, [mounted, open]);

  useEffect(() => {
    return () => {
      if (reducedTimerRef.current !== null) {
        window.clearTimeout(reducedTimerRef.current);
      }
      driverRef.current?.destroy();
      driverRef.current = null;
      onProgressRef.current?.(0);
    };
  }, []);

  const handlePointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (!open || prefersReducedMotion()) return;
    if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select')) return;

    const driver = driverRef.current;
    const pausedAnimation = Boolean(driver?.isAnimating());
    const currentX = driver?.getValue() ?? 0;
    if (pausedAnimation) {
      driver?.stop();
    }

    const drag = dragRef.current;
    drag.active = true;
    drag.pointerId = e.pointerId;
    drag.startX = e.clientX;
    drag.startY = e.clientY;
    drag.anchorClientX = e.clientX;
    drag.baseDrawerX = currentX;
    drag.intent = 'pending';
    drag.pausedAnimation = pausedAnimation;
    drag.tracker.reset();
    drag.tracker.add(currentX, e.timeStamp);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag.active || drag.pointerId !== e.pointerId) return;

    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;

    if (drag.intent === 'pending') {
      const dist = Math.hypot(dx, dy);
      if (dist < DRAG_THRESHOLD_PX) return;

      if (Math.abs(dx) > Math.abs(dy) * 1.15) {
        drag.intent = 'horizontal';
        drag.anchorClientX = e.clientX;
        drag.baseDrawerX = driverRef.current?.getValue() ?? drag.baseDrawerX;
        drag.tracker.reset();
        drag.tracker.add(drag.baseDrawerX, e.timeStamp);
        drawerRef.current?.setAttribute('data-dragging', 'true');
        try {
          drawerRef.current?.setPointerCapture(e.pointerId);
        } catch {
          // Ignore environments where pointer capture is unavailable
        }
      } else {
        drag.intent = 'vertical';
        if (drag.pausedAnimation) {
          driverRef.current?.animateTo(0, { config: SPRING_PRESETS.sheet });
          drag.pausedAnimation = false;
        }
        return;
      }
    }

    if (drag.intent !== 'horizontal') return;

    const width = getDrawerWidth();
    const rawX = drag.baseDrawerX + (e.clientX - drag.anchorClientX);
    const nextX = rawX < 0 ? rubberband(rawX, width, 0.55) : rawX;
    drag.tracker.add(nextX, e.timeStamp);
    driverRef.current?.setImmediate(nextX);
  };

  const finishPointer = (e: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (!drag.active || drag.pointerId !== e.pointerId) return;

    const wasHorizontal = drag.intent === 'horizontal';
    const wasPaused = drag.pausedAnimation;
    drag.active = false;
    drag.pointerId = -1;
    drag.intent = 'pending';
    drag.pausedAnimation = false;
    drawerRef.current?.removeAttribute('data-dragging');

    if (wasHorizontal) {
      try {
        if (drawerRef.current?.hasPointerCapture(e.pointerId)) {
          drawerRef.current.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore release errors
      }
    }

    const driver = driverRef.current;
    if (!driver) return;

    if (!wasHorizontal) {
      if (wasPaused && open) {
        driver.animateTo(0, { config: SPRING_PRESETS.sheet });
      }
      return;
    }

    lastDragEndRef.current = Date.now();

    const width = getDrawerWidth();
    const currentX = driver.getValue();
    const vx = cancelled ? 0 : drag.tracker.getVelocity(e.timeStamp);
    const projectedX = currentX + project(vx, 0.998);
    const shouldDismiss = !cancelled && (projectedX > width * 0.42 || currentX > width * 0.55);

    if (shouldDismiss) {
      dismissHandledRef.current = true;
      driver.animateTo(width, {
        config: { damping: 1.0, response: 0.30, restDelta: 0.5, restSpeed: 1 },
        velocity: vx,
        onComplete: () => {
          onProgressRef.current?.(0);
          setMounted(false);
        },
      });
      onCloseRef.current();
    } else {
      const config = Math.abs(vx) >= 120 ? SPRING_PRESETS.sheetFlick : SPRING_PRESETS.sheet;
      driver.animateTo(0, { config, velocity: vx });
    }
  };

  if (!mounted) return null;

  return (
    <div
      ref={backdropRef}
      className="drawer-backdrop"
      style={{ pointerEvents: open ? 'auto' : 'none' }}
      onMouseDown={(e) => {
        if (open && e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        ref={drawerRef}
        className="history-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="history-drawer-title"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishPointer(e, false)}
        onPointerCancel={(e) => finishPointer(e, true)}
        onClickCapture={(e: ReactMouseEvent<HTMLElement>) => {
          if (Date.now() - lastDragEndRef.current < 120) {
            e.preventDefault();
            e.stopPropagation();
          }
        }}
      >
        <span className="drawer-grabber" aria-hidden="true" />
        <div className="drawer-header">
          <div>
            <h2 id="history-drawer-title">历史审查</h2>
            <p>保存在此浏览器 · 最多 30 份</p>
          </div>
          <button className="icon-button" onClick={onClose} aria-label="关闭历史审查">
            <X size={20} />
          </button>
        </div>
        {history.length === 0 ? (
          <div className="empty-history">
            <FileText size={34} />
            <strong>暂无历史报告</strong>
            <p>在报告页点击“保存历史”即可留存。</p>
          </div>
        ) : (
          <div className="history-list">
            {history.map((review) => (
              <article key={review.id}>
                <RiskBadge risk={review.riskLevel} />
                <h3>{review.name}</h3>
                <span>
                  <Clock3 size={13} />
                  {new Date(review.savedAt).toLocaleString('zh-CN')}
                </span>
                <div>
                  <button className="secondary" onClick={() => onOpen(review)}>
                    打开报告
                  </button>
                  <button
                    className="icon-button danger"
                    onClick={() => onDelete(review.id)}
                    aria-label="删除历史"
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </aside>
    </div>
  );
}
