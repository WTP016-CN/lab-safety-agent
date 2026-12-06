import {
  Check,
  ChevronDown,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  RefreshCw,
  Search,
  Settings2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { LlmRequestError, fetchModelIds, isValidChatCompletionsUrl } from '../agent/llmClient';
import type { ModelSettings } from '../agent/types';
import {
  filterModelIds,
  pickSelectedModel,
  shouldShowModelSearch,
} from '../utils/modelDropdown';
import {
  SPRING_PRESETS,
  createSpringDriver,
  prefersReducedMotion,
  type SpringDriver,
} from '../utils/spring';
import { DEFAULT_SETTINGS } from '../utils/storage';

type ProviderMode = 'deepseek' | 'custom';
type ModelStatus = { state: 'idle' | 'loading' | 'success' | 'error'; message?: string };

const DEEPSEEK_URL = DEFAULT_SETTINGS.baseUrl;
const isDeepSeekUrl = (url: string) =>
  url.trim().replace(/\/+$/, '').toLowerCase() === DEEPSEEK_URL;

interface ModelSettingsDialogProps {
  initial: ModelSettings;
  open: boolean;
  onClose: () => void;
  onSave: (settings: ModelSettings) => void;
  onProgressChange?: (progress: number) => void;
}

export function ModelSettingsDialog({ initial, open, onClose, onSave, onProgressChange }: ModelSettingsDialogProps) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) {
    setMounted(true);
  }

  const initialMode: ProviderMode = isDeepSeekUrl(initial.baseUrl) ? 'deepseek' : 'custom';
  const [mode, setMode] = useState<ProviderMode>(initialMode);
  const [settings, setSettings] = useState(initial);
  const [showKey, setShowKey] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [modelStatus, setModelStatus] = useState<ModelStatus>({ state: 'idle' });
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [highlightIndex, setHighlightIndex] = useState(0);
  const [menuPlacement, setMenuPlacement] = useState<'bottom' | 'top'>('bottom');

  const loadIdRef = useRef(0);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const lastAutoFetchKeyRef = useRef('');
  const deepseekDraftRef = useRef<ModelSettings>(
    initialMode === 'deepseek' ? initial : DEFAULT_SETTINGS,
  );
  const customDraftRef = useRef<ModelSettings>(
    initialMode === 'custom' ? initial : { baseUrl: '', apiKey: '', model: '' },
  );

  const backdropRef = useRef<HTMLDivElement | null>(null);
  const modalRef = useRef<HTMLElement | null>(null);
  const thumbRef = useRef<HTMLSpanElement | null>(null);
  const selectWrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const modalDriverRef = useRef<SpringDriver | null>(null);
  const thumbDriverRef = useRef<SpringDriver | null>(null);
  const onProgressRef = useRef(onProgressChange);
  onProgressRef.current = onProgressChange;
  const prevOpenForThumbRef = useRef(false);
  const dropdownOpenRef = useRef(dropdownOpen);
  dropdownOpenRef.current = dropdownOpen;

  const abortModelFetch = useCallback(() => {
    fetchAbortRef.current?.abort();
    fetchAbortRef.current = null;
  }, []);

  // Discard unsaved edits: reset when closed or opened so stale edits never trigger fetches.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    const nextMode: ProviderMode = isDeepSeekUrl(initial.baseUrl) ? 'deepseek' : 'custom';
    setMode(nextMode);
    setSettings(initial);
    setShowKey(false);
    setModels([]);
    setModelStatus({ state: 'idle' });
    setDropdownOpen(false);
    setSearchQuery('');
    setHighlightIndex(0);
    lastAutoFetchKeyRef.current = '';
    deepseekDraftRef.current = nextMode === 'deepseek' ? initial : DEFAULT_SETTINGS;
    customDraftRef.current = nextMode === 'custom' ? initial : { baseUrl: '', apiKey: '', model: '' };
    if (!open) {
      abortModelFetch();
    }
  }, [open, abortModelFetch]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (dropdownOpenRef.current) {
        event.preventDefault();
        setDropdownOpen(false);
        triggerRef.current?.focus();
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!dropdownOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!selectWrapRef.current?.contains(event.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [dropdownOpen]);

  const applyModalPresentation = (p: number, settled: boolean) => {
    const progress = Math.max(0, Math.min(1, p));
    const backdrop = backdropRef.current;
    const modal = modalRef.current;

    if (backdrop) {
      backdrop.style.opacity = progress.toFixed(4);
    }

    if (modal) {
      modal.style.opacity = Math.min(1, progress * 1.15).toFixed(4);
      if (prefersReducedMotion()) {
        modal.style.transform = '';
        modal.style.filter = '';
      } else if (settled && progress >= 0.999) {
        modal.style.transform = '';
        modal.style.filter = '';
      } else {
        const translateY = (1 - progress) * 12;
        const scale = 0.955 + 0.045 * progress;
        const blur = (1 - progress) * 4;
        modal.style.transform = `translate3d(0, ${translateY.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
        modal.style.filter = blur > 0.05 ? `blur(${blur.toFixed(2)}px)` : '';
      }
    }

    onProgressRef.current?.(progress);
  };

  useLayoutEffect(() => {
    if (!mounted) {
      modalDriverRef.current?.destroy();
      modalDriverRef.current = null;
      thumbDriverRef.current?.destroy();
      thumbDriverRef.current = null;
      prevOpenForThumbRef.current = false;
      return;
    }

    if (!modalDriverRef.current) {
      modalDriverRef.current = createSpringDriver(0, (p, _velocity, settled) => {
        applyModalPresentation(p, settled);
      });
      modalDriverRef.current.setImmediate(0);
    }

    const driver = modalDriverRef.current;
    if (open) {
      driver.animateTo(1, { config: SPRING_PRESETS.modal });
    } else {
      driver.animateTo(0, {
        config: { damping: 1.0, response: 0.24, restDelta: 0.002, restSpeed: 0.01 },
        onComplete: () => {
          onProgressRef.current?.(0);
          setMounted(false);
        },
      });
    }
  }, [mounted, open]);

  useLayoutEffect(() => {
    if (!mounted) return;

    if (!thumbDriverRef.current) {
      const initialIndex = mode === 'deepseek' ? 0 : 1;
      thumbDriverRef.current = createSpringDriver(initialIndex, (value) => {
        if (thumbRef.current) {
          thumbRef.current.style.transform = `translate3d(${(value * 100).toFixed(2)}%, 0, 0)`;
        }
      });
      thumbDriverRef.current.setImmediate(initialIndex);
    }

    const targetIndex = mode === 'deepseek' ? 0 : 1;
    const justOpened = open && !prevOpenForThumbRef.current;
    prevOpenForThumbRef.current = open;

    if (justOpened || prefersReducedMotion()) {
      thumbDriverRef.current.setImmediate(targetIndex);
    } else if (open) {
      thumbDriverRef.current.animateTo(targetIndex, { config: SPRING_PRESETS.snappy });
    }
  }, [mounted, open, mode]);

  useEffect(() => {
    return () => {
      abortModelFetch();
      modalDriverRef.current?.destroy();
      modalDriverRef.current = null;
      thumbDriverRef.current?.destroy();
      thumbDriverRef.current = null;
      onProgressRef.current?.(0);
    };
  }, [abortModelFetch]);

  const endpointValid = isValidChatCompletionsUrl(settings.baseUrl);
  const canFetchModels = endpointValid && Boolean(settings.apiKey.trim());
  const selectedInList = models.length > 0 && models.includes(settings.model.trim());
  const isClearingToDefault =
    Boolean(initial.apiKey.trim()) &&
    isDeepSeekUrl(settings.baseUrl) &&
    !settings.apiKey.trim() &&
    settings.model === DEFAULT_SETTINGS.model;
  const canSave = endpointValid && (selectedInList || isClearingToDefault);

  const loadModels = useCallback((baseUrl: string, apiKey: string) => {
    abortModelFetch();
    const loadId = ++loadIdRef.current;
    const controller = new AbortController();
    fetchAbortRef.current = controller;

    setModels([]);
    setDropdownOpen(false);
    setSearchQuery('');
    setModelStatus({ state: 'loading', message: '正在拉取模型列表…' });

    fetchModelIds({ baseUrl, apiKey }, { signal: controller.signal })
      .then((ids) => {
        if (loadId !== loadIdRef.current || controller.signal.aborted) return;
        setModels(ids);
        setSettings((current) => ({
          ...current,
          model: pickSelectedModel(current.model, ids),
        }));
        setModelStatus({ state: 'success', message: `已获取 ${ids.length} 个可用模型` });
      })
      .catch((error: unknown) => {
        if (loadId !== loadIdRef.current || controller.signal.aborted) return;
        if (error instanceof LlmRequestError && error.message === '请求已取消。') return;
        setModelStatus({ state: 'error', message: error instanceof Error ? error.message : '拉取模型列表失败' });
      });
  }, [abortModelFetch]);

  useEffect(() => {
    if (!open || !canFetchModels) return;
    const key = `${settings.baseUrl.trim()}||${settings.apiKey.trim()}`;
    if (lastAutoFetchKeyRef.current === '') {
      lastAutoFetchKeyRef.current = key;
      loadModels(settings.baseUrl, settings.apiKey);
      return;
    }
    if (lastAutoFetchKeyRef.current === key) return;
    const timer = setTimeout(() => {
      lastAutoFetchKeyRef.current = key;
      loadModels(settings.baseUrl, settings.apiKey);
    }, 450);
    return () => clearTimeout(timer);
  }, [open, canFetchModels, settings.apiKey, settings.baseUrl, loadModels]);

  const showSearch = shouldShowModelSearch(models);
  const filteredModels = useMemo(
    () => (showSearch ? filterModelIds(models, searchQuery) : models),
    [models, searchQuery, showSearch],
  );
  const safeHighlightIndex =
    filteredModels.length === 0 ? -1 : Math.max(0, Math.min(highlightIndex, filteredModels.length - 1));

  useEffect(() => {
    if (!dropdownOpen) return;
    if (showSearch) {
      searchInputRef.current?.focus();
    } else {
      listRef.current?.focus();
    }
  }, [dropdownOpen, showSearch]);

  useEffect(() => {
    if (!dropdownOpen || safeHighlightIndex < 0) return;
    const optionEl = listRef.current?.querySelector<HTMLElement>(`[data-index="${safeHighlightIndex}"]`);
    optionEl?.scrollIntoView({ block: 'nearest' });
  }, [dropdownOpen, safeHighlightIndex]);

  const openDropdown = () => {
    if (modelStatus.state === 'loading' || models.length === 0) return;
    const triggerRect = triggerRef.current?.getBoundingClientRect();
    const modalRect = modalRef.current?.getBoundingClientRect();
    if (triggerRect) {
      const bottomLimit = modalRect ? Math.min(modalRect.bottom, window.innerHeight) : window.innerHeight;
      const topLimit = modalRect ? Math.max(modalRect.top, 0) : 0;
      const spaceBelow = bottomLimit - triggerRect.bottom;
      const spaceAbove = triggerRect.top - topLimit;
      setMenuPlacement(spaceBelow < 240 && spaceAbove > spaceBelow ? 'top' : 'bottom');
    } else {
      setMenuPlacement('bottom');
    }

    const currentIdx = models.indexOf(settings.model.trim());
    setSearchQuery('');
    setHighlightIndex(currentIdx >= 0 ? currentIdx : 0);
    setDropdownOpen(true);
  };

  const toggleDropdown = () => {
    if (dropdownOpen) {
      setDropdownOpen(false);
    } else {
      openDropdown();
    }
  };

  const selectModelId = (modelId: string) => {
    setSettings((current) => ({ ...current, model: modelId }));
    setDropdownOpen(false);
    setSearchQuery('');
    triggerRef.current?.focus();
  };

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
      if (!dropdownOpen) {
        event.preventDefault();
        openDropdown();
      }
    }
  };

  const handleDropdownKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (filteredModels.length === 0) return;
      setHighlightIndex((current) => (current + 1) % filteredModels.length);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (filteredModels.length === 0) return;
      setHighlightIndex((current) => (current - 1 + filteredModels.length) % filteredModels.length);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (safeHighlightIndex >= 0 && filteredModels[safeHighlightIndex]) {
        selectModelId(filteredModels[safeHighlightIndex]);
      }
      return;
    }
    if (event.key === 'Tab') {
      setDropdownOpen(false);
    }
  };

  const switchMode = (nextMode: ProviderMode) => {
    if (nextMode === mode) {
      if (nextMode === 'deepseek') {
        setSettings((current) => ({
          ...current,
          baseUrl: DEEPSEEK_URL,
          model: current.model.trim() ? current.model : 'deepseek-flash',
        }));
      }
      return;
    }
    abortModelFetch();
    loadIdRef.current += 1;
    lastAutoFetchKeyRef.current = '';
    setModels([]);
    setDropdownOpen(false);
    setSearchQuery('');
    setModelStatus({ state: 'idle' });
    if (nextMode === 'deepseek') {
      customDraftRef.current = settings;
      const saved = deepseekDraftRef.current;
      setMode('deepseek');
      setSettings({
        baseUrl: DEEPSEEK_URL,
        model: saved.model.trim() ? saved.model : 'deepseek-flash',
        apiKey: saved.apiKey,
      });
    } else {
      deepseekDraftRef.current = settings;
      setMode('custom');
      setSettings(customDraftRef.current);
    }
  };

  const handleUrlChange = (value: string) => {
    abortModelFetch();
    loadIdRef.current += 1;
    setModels([]);
    setDropdownOpen(false);
    setSearchQuery('');
    setModelStatus({ state: 'idle' });
    setSettings((current) => ({ ...current, baseUrl: value }));
  };

  const handleApiKeyChange = (value: string) => {
    abortModelFetch();
    loadIdRef.current += 1;
    setModels([]);
    setDropdownOpen(false);
    setSearchQuery('');
    setModelStatus({ state: 'idle' });
    setSettings((current) => ({ ...current, apiKey: value }));
  };

  const refreshModels = () => {
    lastAutoFetchKeyRef.current = `${settings.baseUrl.trim()}||${settings.apiKey.trim()}`;
    loadModels(settings.baseUrl, settings.apiKey);
  };

  const handleSave = () => {
    if (!canSave) return;
    onSave({
      baseUrl: settings.baseUrl.trim().replace(/\/+$/, ''),
      apiKey: settings.apiKey.trim(),
      model: settings.model.trim(),
    });
    onClose();
  };

  const triggerText = (() => {
    if (modelStatus.state === 'loading') return '正在拉取可用模型…';
    if (!endpointValid) return '请先输入有效的 /chat/completions 地址';
    if (!settings.apiKey.trim()) return '请先填写 API Key 以自动获取模型列表';
    if (modelStatus.state === 'error') return '拉取模型失败，请检查地址与 Key 后重试';
    if (models.length === 0) return '暂无可用模型，请点击右上角“拉取模型”';
    if (selectedInList) return settings.model.trim();
    return '请选择可用模型';
  })();

  if (!mounted) return null;
  return (
    <div
      ref={backdropRef}
      className="modal-backdrop"
      style={{ pointerEvents: open ? 'auto' : 'none' }}
      onMouseDown={(e) => { if (open && e.target === e.currentTarget) onClose(); }}
    >
      <section ref={modalRef} className="modal card" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <div className="modal-header">
          <span className="form-icon"><Settings2 size={20} /></span>
          <div><h2 id="settings-title">模型设置</h2><p>DeepSeek 或第三方 OpenAI-Compatible API</p></div>
          <button className="icon-button" onClick={onClose} aria-label="关闭"><X size={20} /></button>
        </div>
        <div className="provider-tabs" role="tablist" aria-label="模型服务商模式">
          <span ref={thumbRef} className="segmented-thumb" aria-hidden="true" />
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'deepseek'}
            className={mode === 'deepseek' ? 'selected' : ''}
            onClick={() => switchMode('deepseek')}
          >
            DeepSeek
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'custom'}
            className={mode === 'custom' ? 'selected' : ''}
            onClick={() => switchMode('custom')}
          >
            第三方 API 链接
          </button>
        </div>
        <label className="field">
          <span>API 地址（须填到 /chat/completions）</span>
          <input
            value={settings.baseUrl}
            onChange={(e) => handleUrlChange(e.target.value)}
            placeholder={mode === 'deepseek' ? DEEPSEEK_URL : 'https://example.com/v1/chat/completions'}
          />
          {settings.baseUrl.trim() && !endpointValid
            ? <small className="models-status error">请输入完整的 http(s) 接口地址，且必须以 /chat/completions 结尾</small>
            : <small>所有接口均须完整填写到 /chat/completions（不会自动拼接路径）</small>}
        </label>
        <label className="field">
          <span>API Key</span>
          <div className="key-input">
            <KeyRound size={17} />
            <input
              type={showKey ? 'text' : 'password'}
              value={settings.apiKey}
              onChange={(e) => handleApiKeyChange(e.target.value)}
              placeholder="sk-…（填写后自动拉取模型列表）"
              autoComplete="off"
            />
            <button type="button" onClick={() => setShowKey(!showKey)} aria-label={showKey ? '隐藏密钥' : '显示密钥'}>
              {showKey ? <EyeOff size={17} /> : <Eye size={17} />}
            </button>
          </div>
          <small>仅保存在当前浏览器的 localStorage，不会写入报告或日志</small>
        </label>
        <div className="field">
          <span className="field-label-row">
            <span>选择模型</span>
            <button
              type="button"
              className="models-refresh"
              onClick={refreshModels}
              disabled={modelStatus.state === 'loading' || !canFetchModels}
            >
              {modelStatus.state === 'loading' ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
              拉取模型
            </button>
          </span>
          <div className="model-select" ref={selectWrapRef}>
            <button
              ref={triggerRef}
              type="button"
              role="combobox"
              aria-haspopup="listbox"
              aria-expanded={dropdownOpen}
              aria-controls="safebeaker-model-listbox"
              className={`model-select-trigger${dropdownOpen ? ' open' : ''}`}
              disabled={modelStatus.state === 'loading' || models.length === 0}
              onClick={toggleDropdown}
              onKeyDown={handleTriggerKeyDown}
            >
              <span className={selectedInList ? 'model-select-value' : 'model-select-placeholder'}>
                {triggerText}
              </span>
              <ChevronDown size={16} className={`model-select-chevron${dropdownOpen ? ' rotated' : ''}`} />
            </button>
            {dropdownOpen && models.length > 0 && (
              <div className="model-dropdown-menu" data-placement={menuPlacement}>
                {showSearch && (
                  <div className="model-search-box">
                    <Search size={14} className="model-search-icon" />
                    <input
                      ref={searchInputRef}
                      type="text"
                      value={searchQuery}
                      onChange={(e) => {
                        setSearchQuery(e.target.value);
                        setHighlightIndex(0);
                      }}
                      onKeyDown={handleDropdownKeyDown}
                      placeholder="搜索模型名称…"
                      aria-label="搜索可用模型"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        className="model-search-clear"
                        onClick={() => {
                          setSearchQuery('');
                          setHighlightIndex(0);
                          searchInputRef.current?.focus();
                        }}
                        aria-label="清空搜索"
                      >
                        <X size={13} />
                      </button>
                    )}
                    <span className="model-search-count">匹配 {filteredModels.length} / {models.length}</span>
                  </div>
                )}
                <div
                  id="safebeaker-model-listbox"
                  role="listbox"
                  aria-label="可用模型列表"
                  className="model-dropdown-list"
                  ref={listRef}
                  onKeyDown={!showSearch ? handleDropdownKeyDown : undefined}
                  tabIndex={!showSearch ? -1 : undefined}
                >
                  {filteredModels.length === 0 ? (
                    <div className="model-dropdown-empty">未找到匹配「{searchQuery.trim()}」的模型</div>
                  ) : (
                    filteredModels.map((modelId, index) => {
                      const isSelected = settings.model.trim() === modelId;
                      const isHighlighted = index === safeHighlightIndex;
                      return (
                        <button
                          key={modelId}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          data-index={index}
                          className={`model-option${isSelected ? ' selected' : ''}${isHighlighted ? ' highlighted' : ''}`}
                          onMouseEnter={() => setHighlightIndex(index)}
                          onClick={() => selectModelId(modelId)}
                        >
                          <span className="model-option-name">{modelId}</span>
                          {isSelected && <Check size={15} className="model-option-check" />}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>
          {modelStatus.message ? (
            <small className={`models-status ${modelStatus.state}`}>
              {modelStatus.message}{modelStatus.state === 'success' && showSearch ? ' · 支持关键词搜索筛选' : ''}
            </small>
          ) : (
            <small>模型列表由 API 地址与 API Key 自动拉取，仅支持从下拉列表中选择</small>
          )}
        </div>
        <div className="settings-note">纯前端调用需要模型服务商允许浏览器跨域访问；请勿在公共设备保存个人密钥。</div>
        <div className="modal-footer">
          <button
            type="button"
            className="text-button"
            onClick={() => {
              abortModelFetch();
              loadIdRef.current += 1;
              lastAutoFetchKeyRef.current = '';
              setMode('deepseek');
              setSettings(DEFAULT_SETTINGS);
              deepseekDraftRef.current = DEFAULT_SETTINGS;
              setModels([]);
              setDropdownOpen(false);
              setSearchQuery('');
              setModelStatus({ state: 'idle' });
            }}
          >
            <ExternalLink size={14} /> 恢复默认
          </button>
          <button type="button" className="primary" onClick={handleSave} disabled={!canSave}>保存设置</button>
        </div>
      </section>
    </div>
  );
}
