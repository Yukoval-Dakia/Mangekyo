import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from "react";
import { Disclosure } from "../components/Disclosure";
import { Icon } from "../icons";
import { purposeChoices, purposePresets, readStoredPurpose, type IntakePurpose } from "../intake-purpose";
import { materialFetchHelpers } from "../quick-capture-api";
import { chatPath, materialPath, type ChatLink, type Material } from "../workspace";

export type QuickModalMode = "capture" | "search";

const staticTargets = [
  { label: "今天", detail: "今日安排与节奏", href: "/today" },
  { label: "课堂", detail: "正式开课与近期课堂", href: "/classroom" },
  { label: "材料", detail: "来源、试卷、错题与教材", href: "/materials" },
  { label: "词书与背诵", detail: "词书库、个人复习与背诵", href: "/materials?tab=memorize" },
  { label: "同伴", detail: "学习同伴完整对话页", href: "/companion" },
  { label: "收件箱", detail: "待确认事项与系统提议", href: "/inbox" },
  { label: "我", detail: "学习目标、记忆与设置", href: "/me" },
  { label: "记忆网络", detail: "同伴记住了什么与改写记忆", href: "/me/memory" },
  { label: "完整交入页", detail: "批量导入文件或拍照", href: "/intake" },
  { label: "教材", detail: "自建与阅读教材", href: "/textbooks" },
  { label: "错题回看", detail: "历史错题复盘", href: "/review" },
  { label: "笔记", detail: "整理过的学习笔记", href: "/notes" },
  { label: "设置学习背景", detail: "补充目标、考试节点和已有基础", href: "/onboarding" },
];

export function QuickCaptureModal({
  initialMode,
  materials,
  chats,
  onClose,
  onSaved,
  onNavigate,
}: {
  initialMode: QuickModalMode;
  materials: Material[];
  chats: ChatLink[];
  onClose: () => void;
  onSaved: (href: string) => void;
  onNavigate: (href: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<QuickModalMode>(initialMode);
  const [query, setQuery] = useState("");
  const [text, setText] = useState("");
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [purposeOverride, setPurposeOverride] = useState<IntakePurpose | null>(null);
  const savedPurpose = readStoredPurpose();
  const purpose = purposeOverride ?? savedPurpose;
  const [temporaryText, setTemporaryText] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  function updatePurpose(next: IntakePurpose) {
    setPurposeOverride(next === savedPurpose ? null : next);
    setTemporaryText(null);
  }
  const [error, setError] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const searchItems = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const toMaterial = (item: Material) => ({ label: item.title, detail: "材料", href: materialPath(item.id) });
    const toChat = (item: ChatLink) => ({ label: item.title, detail: "对话", href: chatPath(item.id) });
    if (!needle) {
      return [...staticTargets.slice(0, 8), ...materials.slice(0, 4).map(toMaterial), ...chats.slice(0, 2).map(toChat)].slice(0, 12);
    }
    const match = (item: { label: string; detail: string }) =>
      item.label.toLowerCase().includes(needle) || item.detail.toLowerCase().includes(needle);
    return [
      ...staticTargets.filter(match),
      ...materials.filter(item => item.title.toLowerCase().includes(needle) || "材料".includes(needle)).map(toMaterial),
      ...chats.filter(item => item.title.toLowerCase().includes(needle) || "对话".includes(needle)).map(toChat),
    ].slice(0, 12);
  }, [materials, chats, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, mode, searchItems.length]);

  useEffect(() => {
    setActiveIndex((index) => Math.min(index, Math.max(0, searchItems.length - 1)));
  }, [searchItems.length]);

  useEffect(() => {
    if (mode !== "search" || searchItems.length === 0) return;
    const active = ref.current?.querySelector(`#quick-result-${activeIndex}`);
    active?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, mode, searchItems]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || (!text.trim() && !file)) return;
    setBusy(true);
    setError("");
    setTemporaryText(null);
    const controller = new AbortController();
    request.current = controller;
    try {
      const original = file ?? new File([text.trim()], '交入文本.txt', {type: 'text/plain'});
      const title = file ? file.name.replace(/\.[^.]+$/, "") : text.trim().slice(0, 60);
      const result = await materialFetchHelpers.submitIntake(original, title || "快速交入", purpose, controller.signal);
      setPurposeOverride(null);
      setFile(undefined);
      setText('');
      if (result.purposePreset === 'ephemeral_24h') setTemporaryText(result.text);
      else onSaved(`/materials/saved/${encodeURIComponent(result.id)}`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "交入尚未确认，请重试。");
    } finally {
      setBusy(false);
    }
  }

  function handleBackdrop(event: MouseEvent<HTMLDialogElement>) {
    if (!busy && event.target === ref.current) onClose();
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((index) => searchItems.length ? (index + 1) % searchItems.length : 0);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => searchItems.length ? (index - 1 + searchItems.length) % searchItems.length : 0);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const item = searchItems[activeIndex] ?? searchItems[0];
      if (item) onNavigate(item.href);
    }
  }

  return (
    <dialog
      ref={ref}
      className="quick-capture-dialog"
      aria-labelledby="quick-capture-title"
      onClose={onClose}
      onCancel={event => { if (busy) event.preventDefault(); }}
      onClick={handleBackdrop}
    >
      <header className="dialog-heading">
        <div>
          <h2 id="quick-capture-title">{mode === "capture" ? "交入材料" : "搜索"}</h2>
          <p>{mode === "capture" ? "一句话、拍照或 PDF，先不用选学科填表。" : "快速直达学习页面、材料或历史对话（⌘ / Ctrl + K）。"}</p>
        </div>
        <button className="icon-button" type="button" onClick={onClose} disabled={busy} aria-label="关闭弹窗"><Icon name="close" /></button>
      </header>
      <div className="quick-tabs" role="tablist" aria-label="快捷入口切换">
        <button type="button" role="tab" id="quick-tab-capture" aria-selected={mode === "capture"} aria-controls="quick-panel" disabled={busy} onClick={() => setMode("capture")}>
          快速交入
        </button>
        <button type="button" role="tab" id="quick-tab-search" aria-selected={mode === "search"} aria-controls="quick-panel" disabled={busy} onClick={() => setMode("search")}>
          快速跳转
        </button>
      </div>
      {mode === "capture" ? (
        <form id="quick-panel" role="tabpanel" aria-labelledby="quick-tab-capture" onSubmit={submit}>
          <label className="field">
            <span>一句话</span>
            <textarea
              rows={4}
              value={text}
              disabled={busy || !!file}
              onChange={event => setText(event.target.value)}
              placeholder="写下材料里的问题、你的想法，或直接选择拍照 / PDF。"
            />
          </label>
          <label className="quick-file">
            <input type="file" disabled={busy || Boolean(text.trim())} accept="application/pdf,image/png,image/jpeg,image/webp" onChange={event => setFile(event.target.files?.[0] ?? undefined)} />
            <span>{file ? file.name : "选择拍照或 PDF"}</span>
            <Icon name="document" />
          </label>
          {file && <button type="button" className="text-button" disabled={busy} onClick={() => {
            const picker = ref.current?.querySelector<HTMLInputElement>('input[type=file]');
            if (picker) picker.value = '';
            setFile(undefined);
          }}>移除文件</button>}
          <label className="field">
            <span id="quick-purpose-label">本次用途</span>
            <select aria-labelledby="quick-purpose-label" value={purpose} disabled={busy} onChange={event => updatePurpose(event.target.value as IntakePurpose)}>
              {purposeChoices.map(choice => <option key={choice} value={choice}>{purposePresets[choice].label}</option>)}
            </select>
          </label>
          <p>{purposePresets[purpose].privacy}</p>
          {temporaryText !== null && <Disclosure defaultOpen summary="临时原件已销毁 · 本次识别结果">
            <p style={{whiteSpace: 'pre-wrap'}}>{temporaryText || '本机没有识别出文字。'}</p>
          </Disclosure>}
          {error && <p className="error-text" role="alert">{error}</p>}
          <div className="dialog-actions">
            <button className="text-button" type="button" disabled={busy} onClick={() => onNavigate("/intake")}>
              批量交入
            </button>
            <button className="text-button" type="button" disabled={busy} onClick={onClose}>取消</button>
            <button className="primary-button" disabled={busy || (!text.trim() && !file)}>
              {busy ? "正在交入…" : "交入"} <Icon name="plus" />
            </button>
          </div>
        </form>
      ) : (
        <div id="quick-panel" role="tabpanel" aria-labelledby="quick-tab-search">
          <input
            className="quick-search-input"
            type="search"
            autoFocus
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder="输入页面名称、材料或对话关键词…"
            aria-label="搜索学习页面、材料或对话"
            aria-expanded={searchItems.length > 0}
            aria-controls="quick-results-list"
            aria-activedescendant={searchItems.length ? `quick-result-${activeIndex}` : undefined}
            role="combobox"
          />
          {searchItems.length > 0 ? (
            <>
              <ul className="quick-results" id="quick-results-list" role="listbox" aria-label="搜索结果">
                {searchItems.map((item, index) => (
                  <li
                    key={item.href + item.label}
                    id={`quick-result-${index}`}
                    role="option"
                    aria-selected={index === activeIndex}
                    data-active={index === activeIndex ? "true" : undefined}
                    onMouseEnter={() => setActiveIndex(index)}
                  >
                    <button
                      type="button"
                      onClick={() => onNavigate(item.href)}
                    >
                      <span>{item.label}</span>
                      <small>{item.detail}</small>
                    </button>
                  </li>
                ))}
              </ul>
              <p className="quick-hints">
                <kbd>↑</kbd><kbd>↓</kbd> 选择 · <kbd>Enter</kbd> 打开 · <kbd>Esc</kbd> 关闭
              </p>
            </>
          ) : (
            <p className="quick-empty">没有匹配项，可以切换到「快速交入」直接记录新材料。</p>
          )}
        </div>
      )}
    </dialog>
  );
}
