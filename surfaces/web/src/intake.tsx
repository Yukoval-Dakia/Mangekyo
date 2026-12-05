import { EraseOriginal } from './erasure';
import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, requestId } from './api';
import { Disclosure } from './ui';
import { Icon } from './icons';
import { IntakeQuestionCards, type IntakeQuestionCard } from './IntakeQuestionCards';
import MathText from './math-text';
import type { Settings } from './api';
import { normalizeConceptTags } from './shared/safe-values';
import { formatFileSize } from './today-v2/shared';
import './intake.css';
import { PaperOverlayReview } from './workbook-v2/paper-overlay-review';
import { copySourceLink, SelectionAskBar } from './ui/DeepWorkKit';
import { scrollToQuote } from './passage-anchor';
export type IntakeMetadata = {
  learnerNote?: string;
    purposePreset?: 'save_only' | 'learning' | 'turn_only';
    revision: number;
    teaching?: boolean;
    id: string;
    title: string;
    text: string;
    characterCount: number;
    truncated: boolean;
    fullText: string | null;
    extraction: {
        status: 'pending' | 'ok' | 'partial' | 'failed' | 'corrected';
        method: 'mineru' | 'pdfkit' | 'vision' | 'vision_llm' | 'vision_fallback' | 'pdfkit+vision' | 'utf8' | 'learner';
        error: string | null;
        warnings: string[];
        pages: number | null;
        truncated: boolean;
        characterCount: number;
        paperProcess?: readonly unknown[];
        stage?: 'queued' | 'extracting' | 'ready' | 'fallback' | 'failed';
        drafts?: {
            questions: readonly {
                draftId: string;
                index: number;
                questionNumber: string;
                questionType: IntakeQuestionCard['kind'];
                stem: string;
                options: readonly {
                    label: string;
                    text: string;
                }[];
                studentAnswer: IntakeQuestionCard['studentAnswer'];
                redInk: IntakeQuestionCard['redPenMark'];
                unclearSegments: readonly string[];
                sharedMaterial?: NonNullable<IntakeQuestionCard['sharedMaterial']>;
                parts?: NonNullable<IntakeQuestionCard['parts']>;
                conceptTags?: readonly string[];
                pageNumber?: number;
            }[];
        };
    };
    questionCards?: readonly IntakeQuestionCard[];
    original: {
        name: string;
        mediaType: string;
        size: number;
        sha256: string;
    };
    originals?: readonly {
        readonly page: number;
        readonly name: string;
        readonly mediaType: string;
        readonly size: number;
        readonly sha256: string;
    }[];
    pageCount?: number | null;
    pageExtractions?: readonly {
        readonly page: number;
        readonly status: 'pending' | 'ready' | 'fallback' | 'failed';
        readonly method: 'vision_llm' | 'vision_fallback';
        readonly text: string;
        readonly error: string | null;
        readonly warnings: readonly string[];
        readonly questionCount: number;
    }[];
    retryableVisionPages?: readonly number[];
    corrected: boolean;
    backgroundResearch?: 'allowed' | 'private' | 'all';
    requestedExtraction?: 'mineru' | 'vision_llm';
    intakeStatus: 'queued' | 'extracting' | 'ready' | 'fallback' | 'failed';
    canRetryVision: boolean;
};
const intakeLimit = 25 * 1024 * 1024;
function typeLabel(mediaType: string) {
    if (mediaType === 'application/pdf')
        return 'PDF';
    if (mediaType.startsWith('image/'))
        return '照片';
    return mediaType === 'text/markdown' ? 'Markdown' : '文本';
}
const MAX_EXTRACTION_POLL_ATTEMPTS = 60;
const statusLabels = {
    pending: '等待识别',
    ok: '已抽取文字',
    partial: '部分抽取',
    corrected: '已手动更正',
    failed: '抽取失败',
};
function extractionStatusLabel(metadata: IntakeMetadata) {
    if (metadata.purposePreset === 'save_only' && metadata.extraction.method === 'learner' && metadata.extraction.status === 'failed')
        return '原件已保存';
    if (metadata.extraction.status !== 'pending')
        return statusLabels[metadata.extraction.status];
    return metadata.requestedExtraction === 'mineru' ? '等待 MinerU 识别' : '等待视觉模型识别';
}
function pageStatusLabel(status: 'pending' | 'ready' | 'fallback' | 'failed', questionCount: number | undefined) {
    if (status === 'pending')
        return '识别中';
    if (status === 'ready')
        return `已识别${typeof questionCount === 'number' && questionCount > 0 ? ` · ${questionCount} 题` : ''}`;
    if (status === 'fallback')
        return '基础回退';
    return '识别失败';
}
function questionCardsFromMetadata(metadata: IntakeMetadata): readonly IntakeQuestionCard[] {
    if (metadata.questionCards)
        return metadata.questionCards;
    return (metadata.extraction.drafts?.questions ?? []).map(question => {
        const redPenMark = question.redInk;
        const isRedPenError = redPenMark.verdict === 'wrong' || redPenMark.verdict === 'partial' ||
            redPenMark.correction !== null || (question.parts?.some(part => part.redInk &&
            (part.redInk.verdict === 'wrong' || part.redInk.verdict === 'partial' || part.redInk.correction !== null)) ?? false);
        const unclearParts = [
            question.studentAnswer.status === 'unclear'
                ? `学生作答看不清${question.studentAnswer.note ? `（${question.studentAnswer.note}）` : ''}`
                : null,
            redPenMark.verdict === 'unclear' ? '红笔批改看不清' : null,
            question.unclearSegments.length > 0 ? `模糊位置：${question.unclearSegments.join('；')}` : null,
        ].filter((part): part is string => part !== null);
        return {
            draftId: question.draftId,
            index: question.index,
            number: question.questionNumber,
            kind: question.questionType,
            stem: question.stem,
            options: question.options,
            studentAnswer: question.studentAnswer,
            redPenMark,
            ...(question.sharedMaterial ? { sharedMaterial: question.sharedMaterial } : {}),
            ...(question.parts ? { parts: question.parts } : {}),
            conceptTags: normalizeConceptTags(question.conceptTags),
            isRedPenError,
            unclearNotice: unclearParts.length > 0 ? unclearParts.join('；') : null,
            ...(question.pageNumber !== undefined ? { pageNumber: question.pageNumber } : {}),
            defaultSelected: isRedPenError,
        };
    });
}
type OriginalProps = {
    id: string;
    receipt?: IntakeMetadata;
    previewText?: string;
    changed?: () => void;
    erase?: () => void;
    settings?: Settings | undefined;
    onNavigate?: ((href: string) => void) | undefined;
    questionCardsFirst?: boolean | undefined;
    onPlainTextChange?: ((isPlain: boolean) => void) | undefined;
    onQuestionCardCountChange?: ((materialId: string, count: number) => void) | undefined;
};
export function MaterialOriginal(props: OriginalProps) {
    return <OriginalDetails key={props.id} {...props}/>;
}
function OriginalDetails({ id, receipt, previewText, changed, erase, settings, onNavigate, questionCardsFirst, onPlainTextChange, onQuestionCardCountChange, }: OriginalProps) {
    const [metadata, setMetadata] = useState<IntakeMetadata | null>(receipt ?? null);
    const latest = useRef(receipt);
    const readGeneration = useRef(0);
    const [refresh, setRefresh] = useState(0);
    const [pollPaused, setPollPaused] = useState(false);
    const currentIsPending = useEffectEvent(() => metadata?.extraction.status === 'pending');
    const syncPreview = useEffectEvent((text: string) => {
        if (previewText !== text)
            changed?.();
    });
    const [plain, setPlain] = useState(false);
    useEffect(() => {
        onPlainTextChange?.(plain);
    }, [plain, onPlainTextChange]);
    const [error, setError] = useState('');
    const [correctionOpen, setCorrectionOpen] = useState(false);
    const [correctionText, setCorrectionText] = useState('');
    const [correctionBusy, setCorrectionBusy] = useState(false);
    const [correctionError, setCorrectionError] = useState('');
    const [enableLearningBusy, setEnableLearningBusy] = useState(false);
    const [enableLearningError, setEnableLearningError] = useState('');
    const [visionRecipient, setVisionRecipient] = useState<string>();
    const canEnableLearning = !!metadata && (metadata.purposePreset ?? 'save_only') === 'save_only' &&
        !metadata.teaching && !metadata.title.startsWith('【考后封存】');
    const isScan = metadata?.original.mediaType === 'application/pdf' || metadata?.original.mediaType.startsWith('image/');
    useEffect(() => {
        if (!canEnableLearning || !isScan || metadata?.fullText?.trim()) return;
        const abort = new AbortController();
        void api<{ visionRecipient?: string }>('/intake/options', { signal: abort.signal })
            .then(options => setVisionRecipient(options.visionRecipient ?? ''))
            .catch(() => { if (!abort.signal.aborted) setVisionRecipient(undefined); });
        return () => abort.abort();
    }, [canEnableLearning, isScan, metadata?.fullText]);
    const [researchBusy, setResearchBusy] = useState(false);
    const [researchError, setResearchError] = useState('');
    const [retryVisionBusy, setRetryVisionBusy] = useState(false);
    const [retryVisionError, setRetryVisionError] = useState('');
    const [pageRetryError, setPageRetryError] = useState('');
    const [retryingPage, setRetryingPage] = useState<number | null>(null);
    const [activePage, setActivePage] = useState(1);
    const [plainSelection, setPlainSelection] = useState(false);
    const fulltextRef = useRef<HTMLDivElement | null>(null);
    const [passageNotice, setPassageNotice] = useState<{
        quote: string;
        degraded: boolean;
        degradationReason?: string;
        staleRevision?: boolean;
        latestRev?: number;
    } | null>(null);
    const [passageHidden, setPassageHidden] = useState(false);
    const [annotations, setAnnotations] = useState<readonly {
        annotationId: string;
        ref: string;
        kind: 'highlight' | 'note';
        note?: string;
        quote: string;
        start?: number;
        end?: number;
        occurrenceIndex?: number;
    }[]>([]);
    const [annotationSeq, setAnnotationSeq] = useState(0);
    const [pageImageFailed, setPageImageFailed] = useState<ReadonlySet<number>>(new Set());
    const [pageAnchorStatus, setPageAnchorStatus] = useState('');
    const [appendBusy, setAppendBusy] = useState(false);
    const [appendError, setAppendError] = useState('');
    const appendInput = useRef<HTMLInputElement>(null);
    const correctionIntent = useRef<{
        text: string;
        revision: number;
        requestId: string;
    } | null>(null);
    const reportedQuestionCards = useRef<string | null>(null);
    const questionCardCount = metadata ? questionCardsFromMetadata(metadata).length : 0;
    // Fixed-revision passage citation resolution: /materials/saved/:id?ref=<opaque-handle>
    const refParams = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
    const ownRef = refParams.get('ownRef');
    const refParam = ownRef ?? refParams.get('ref');
    useEffect(() => {
        if (!refParam || !metadata)
            return;
        let cancelled = false;
        setPassageHidden(false);
        setPassageNotice(null);
        api<{
            hidden: boolean;
            id?: string;
            passage?: {
                granularity: string;
                degraded: boolean;
                degradationReason?: string;
                quote: string;
                start?: number;
                end?: number;
                occurrenceIndex?: number;
                page?: number;
                staleRevision?: boolean;
                latestRev?: number;
            };
        }>(`/bus/${ownRef ? 'own-anchors' : 'resolve'}?ref=${encodeURIComponent(refParam)}`)
            .then(res => {
            if (cancelled)
                return;
            if (res.hidden || res.id !== metadata.id) {
                setPassageHidden(true);
                return;
            }
            const p = res.passage;
            if (!p)
                return;
            setPassageNotice({ quote: p.quote, degraded: p.degraded, ...(p.degradationReason ? { degradationReason: p.degradationReason } : {}), ...(p.staleRevision ? { staleRevision: true } : {}), ...(p.latestRev ? { latestRev: p.latestRev } : {}) });
            if (p.page)
                setActivePage(p.page);
            requestAnimationFrame(() => {
                const root = fulltextRef.current;
                if (root)
                    scrollToQuote(root, p);
            });
        })
            .catch(() => { if (!cancelled)
            setPassageNotice(null); });
        return () => { cancelled = true; };
    }, [ownRef, refParam, metadata?.id, metadata?.revision]);
    // Learner annotations (highlights/notes) pinned to this material.
    useEffect(() => {
        if (!metadata?.id)
            return;
        let cancelled = false;
        api<{
            hidden: boolean;
            items?: {
                annotationId: string;
                ref: string;
                kind: 'highlight' | 'note';
                note?: string;
                quote: string;
                start?: number;
                end?: number;
                occurrenceIndex?: number;
            }[];
        }>(`/bus/annotations?sourceId=${encodeURIComponent(metadata.id)}`)
            .then(res => {
            if (cancelled)
                return;
            setAnnotations(res.hidden ? [] : (res.items ?? []));
        })
            .catch(() => { if (!cancelled)
            setAnnotations([]); });
        return () => { cancelled = true; };
    }, [metadata?.id, metadata?.revision, annotationSeq]);
    useEffect(() => {
        if (!metadata)
            return;
        const reportKey = `${metadata.id}:${questionCardCount}`;
        if (reportedQuestionCards.current === reportKey)
            return;
        reportedQuestionCards.current = reportKey;
        onQuestionCardCountChange?.(metadata.id, questionCardCount);
    }, [metadata, onQuestionCardCountChange, questionCardCount]);
    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        let timer: ReturnType<typeof setTimeout>;
        let attempts = 0;
        const generation = readGeneration.current;
        const stale = () => signal.aborted || generation !== readGeneration.current;
        setPollPaused(false);
        setError('');
        async function read(wasPending: boolean) {
            if (stale())
                return;
            try {
                const value = await api<IntakeMetadata>('/materials/' + encodeURIComponent(id), { signal });
                if (stale())
                    return;
                if (latest.current && latest.current.revision > value.revision) {
                    if (latest.current.extraction.status === 'pending')
                        schedule();
                    return;
                }
                latest.current = value;
                setMetadata(value);
                setPlain(false);
                setError('');
                if (value.extraction.status === 'pending')
                    schedule();
                else
                    syncPreview(value.text);
            }
            catch (loadError) {
                if (stale())
                    return;
                if (wasPending) {
                    setError('暂时无法更新识别状态。');
                    schedule();
                }
                else if (loadError instanceof ApiError && loadError.status === 404) {
                    setPlain(true);
                }
                else {
                    setError('原件信息暂时无法读取。');
                }
            }
        }
        function schedule() {
            if (attempts >= MAX_EXTRACTION_POLL_ATTEMPTS) {
                setPollPaused(true);
                return;
            }
            attempts += 1;
            timer = setTimeout(() => void read(true), 5000);
        }
        if (refresh > 0 || !receipt)
            void read(currentIsPending());
        else if (receipt.extraction.status === 'pending')
            schedule();
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [id, receipt, refresh]);
    function adoptMetadata(value: IntakeMetadata) {
        if (latest.current && latest.current.revision > value.revision)
            return;
        readGeneration.current += 1;
        latest.current = value;
        setMetadata(value);
        setError('');
        setPollPaused(false);
    }
    async function changeResearch(enabled: boolean) {
        if (!metadata || researchBusy || correctionBusy)
            return;
        setResearchBusy(true);
        setResearchError('');
        try {
            adoptMetadata(await api<IntakeMetadata>('/materials/' + encodeURIComponent(id) + '/research-permission', {
                method: 'PUT', body: { expectedRev: metadata.revision, enabled },
            }));
        }
        catch (failure) {
            if (failure instanceof ApiError && failure.status === 409) {
                setResearchError('原件版本已更新。请核对最新状态后重试。');
                setRefresh(n => n + 1);
            }
            else
                setResearchError('后台用途未更新，请重试。');
        }
        finally {
            setResearchBusy(false);
        }
    }
    async function enableLearning() {
        if (!metadata || !canEnableLearning || enableLearningBusy) return;
        setEnableLearningBusy(true);
        setEnableLearningError('');
        try {
            const value = await api<IntakeMetadata>(`/materials/${encodeURIComponent(metadata.id)}/enable-learning`, {
                method: 'POST', body: { expectedRev: metadata.revision },
            });
            adoptMetadata(value);
            changed?.();
            setRefresh(count => count + 1);
        } catch (failure) {
            setEnableLearningError(failure instanceof ApiError ? failure.message : '学习用途未能更新，请重试。');
            if (failure instanceof ApiError && failure.status === 409) setRefresh(count => count + 1);
        } finally {
            setEnableLearningBusy(false);
        }
    }

    async function copyPageAnchor(page: number) {
        if (!metadata) return;
        try {
            const { href } = await api<{ href: string }>('/bus/own-anchors', {
                method: 'POST', body: { id: metadata.id, rev: metadata.revision, granularity: 'page', page },
            });
            await copySourceLink(href);
            setPageAnchorStatus('已复制该页出处。');
        } catch {
            setPageAnchorStatus('出处暂时无法复制。');
        }
    }
    async function retryVision() {
        if (!metadata || retryVisionBusy)
            return;
        setRetryVisionBusy(true);
        setRetryVisionError('');
        try {
            const value = await api<IntakeMetadata>(`/materials/${encodeURIComponent(metadata.id)}/retry-vision`, {
                method: 'POST',
                body: { requestId: requestId(), expectedRev: metadata.revision },
            });
            adoptMetadata(value);
            setRefresh(count => count + 1);
        }
        catch (failure) {
            if (failure instanceof ApiError && failure.status === 409) {
                setRetryVisionError('这份材料已更新或当前状态不能重识别，正在为你刷新最新状态。');
                setRefresh(count => count + 1);
            }
            else {
                setRetryVisionError('视觉重识别暂时没有排队，请稍后重试。');
            }
        }
        finally {
            setRetryVisionBusy(false);
        }
    }
    async function retryVisionPage(page: number) {
        if (!metadata || retryingPage !== null || retryVisionBusy)
            return;
        setRetryingPage(page);
        setPageRetryError('');
        try {
            const value = await api<IntakeMetadata>(`/materials/${encodeURIComponent(metadata.id)}/retry-vision`, {
                method: 'POST',
                body: { requestId: requestId(), expectedRev: metadata.revision, pages: [page] },
            });
            adoptMetadata(value);
            setRefresh(count => count + 1);
        }
        catch (failure) {
            if (failure instanceof ApiError && failure.status === 409) {
                setPageRetryError('这份材料已更新或当前状态不能重识别，正在为你刷新最新状态。');
                setRefresh(count => count + 1);
            }
            else {
                setPageRetryError(`第 ${page} 页重识别暂时没有排队，请稍后重试。`);
            }
        }
        finally {
            setRetryingPage(null);
        }
    }
    async function appendPages(files: readonly File[]) {
        if (!metadata || appendBusy || files.length === 0)
            return;
        const images = files.filter(item => item.type.startsWith('image/') || /\.(?:png|jpe?g|webp|heic|heif|avif|tiff?)$/i.test(item.name));
        if (images.length === 0) {
            setAppendError('续拍加页仅支持照片。');
            return;
        }
        const current = metadata.pageCount ?? metadata.originals?.length ?? 1;
        const room = 6 - current;
        if (room <= 0) {
            setAppendError('这份试卷已满 6 页，无法再加页。');
            return;
        }
        const accepted = images.slice(0, room);
        if (images.length > room) {
            setAppendError(`最多还能加 ${room} 页，已先收前 ${room} 张。`);
        }
        const oversize = accepted.filter(item => item.size > intakeLimit);
        const usable = accepted.filter(item => item.size <= intakeLimit && item.size > 0);
        if (oversize.length > 0) {
            setAppendError(`「${oversize[0]!.name}」超过 25 MB，请先压缩后再加页。`);
        }
        if (usable.length === 0)
            return;
        setAppendBusy(true);
        setAppendError('');
        try {
            const form = new FormData();
            form.set('requestId', requestId());
            form.set('expectedRev', String(metadata.revision));
            for (const file of usable)
                form.append('files', file);
            const response = await fetch(`/api/materials/${encodeURIComponent(metadata.id)}/pages`, {
                method: 'POST',
                body: form,
            });
            if (response.status === 404) {
                setAppendError('这台后端还没有上线续拍加页，请更新后再试。');
                return;
            }
            if (response.status === 409) {
                setAppendError('原件版本已更新，正在为你刷新最新状态。');
                setRefresh(count => count + 1);
                return;
            }
            if (!response.ok) {
                const failure = await response.json().catch(() => null);
                setAppendError(typeof failure?.error === 'string' ? failure.error : '续拍加页未能完成，请再试一次。');
                return;
            }
            const value = (await response.json()) as IntakeMetadata;
            if (!value?.id) {
                setAppendError('续拍回执不完整，请刷新查看。');
                return;
            }
            adoptMetadata(value);
            setRefresh(count => count + 1);
        }
        catch {
            setAppendError('续拍加页未能完成，请再试一次。');
        }
        finally {
            setAppendBusy(false);
            if (appendInput.current)
                appendInput.current.value = '';
        }
    }
    async function saveCorrection(event: FormEvent) {
        event.preventDefault();
        if (correctionBusy || researchBusy || !metadata)
            return;
        const text = correctionText;
        const revision = metadata.revision;
        const previous = correctionIntent.current;
        const next = previous?.text === text && previous.revision === revision ? previous.requestId : requestId();
        correctionIntent.current = { text, revision, requestId: next };
        setCorrectionBusy(true);
        setCorrectionError('');
        try {
            const value = await api<IntakeMetadata>('/materials/' + encodeURIComponent(metadata.id) + '/correction', {
                method: 'POST',
                body: { requestId: next, text, expectedRev: revision },
            });
            adoptMetadata(value);
            correctionIntent.current = null;
            setCorrectionText(text);
            setCorrectionOpen(false);
            changed?.();
        }
        catch (correctionFailure) {
            if (correctionFailure instanceof ApiError && correctionFailure.status === 409) {
                setCorrectionError('原文已有新版本。请与上方最新文字核对后再保存，你的编辑还在。');
                setRefresh(n => n + 1);
            }
            else
                setCorrectionError('更正没有保存，文字还在，请再试一次。');
        }
        finally {
            setCorrectionBusy(false);
        }
    }
    if (plain)
        return null;
    if (!metadata && !error)
        return <p className="muted" role="status">正在读取原件…</p>;
    if (!metadata)
        return (<p className="error-text" role="alert">
        {error} <button className="text-button" onClick={() => setRefresh(n => n + 1)}>重试</button>
      </p>);
    const pageCount = metadata.pageCount ?? metadata.originals?.length ??
        (metadata.original.mediaType.startsWith('image/') ? 1 : null);
    const pageExtractions = metadata.pageExtractions ?? [];
    const retryablePages = new Set(metadata.retryableVisionPages ?? []);
    const isPhotoMaterial = metadata.original.mediaType.startsWith('image/');
    const currentPage = Math.min(Math.max(1, activePage), pageCount ?? 1);
    const singlePageFallbackStatus: 'pending' | 'ready' | 'fallback' | 'failed' = metadata.intakeStatus === 'failed' || metadata.extraction.status === 'failed'
        ? 'failed'
        : metadata.intakeStatus === 'fallback' || metadata.extraction.method === 'vision_fallback'
            ? 'fallback'
            : metadata.intakeStatus === 'queued'
                || metadata.intakeStatus === 'extracting'
                || metadata.extraction.status === 'pending'
                ? 'pending'
                : 'ready';
    const initialQuestionCards = questionCardsFromMetadata(metadata);
    const questionCards = (<IntakeQuestionCards materialId={metadata.id} materialTitle={metadata.title} materialRev={metadata.revision} extractionStatus={metadata.extraction.status} initialCards={initialQuestionCards} settings={settings} onNavigate={onNavigate} pageCount={pageCount} onSelectPage={setActivePage} onCorrectAnswer={async (edit) => {
            try {
                const value = await api<IntakeMetadata>('/materials/' + encodeURIComponent(metadata.id) + '/correction', {
                    method: 'POST', body: edit,
                });
                adoptMetadata(value);
                changed?.();
            }
            catch (failure) {
                if (failure instanceof ApiError && failure.status === 409)
                    setRefresh(n => n + 1);
                throw failure;
            }
        }}/>);
    return (<section className={`intake-original${questionCardsFirst ? ' intake-original-cards-first' : ''}${isPhotoMaterial && pageCount !== null && pageCount >= 1 ? ' has-photo-pages' : ''}`} aria-label="原件与完整抽取">
      {questionCardsFirst ? questionCards : null}
      <header className="intake-original-head">
        <div>
          <h2>原件与完整抽取</h2>
          <p>
            {metadata.original.name} · {typeLabel(metadata.original.mediaType)} · {formatFileSize(metadata.original.size) ?? `${metadata.original.size} B`}
          </p>
        </div>
        <a className="tonal-button" href={`/api/materials/${encodeURIComponent(metadata.id)}/original`} download={metadata.original.name}>
          <Icon name="document"/> 下载原件
        </a>
      </header>
      {metadata.learnerNote?.trim() && <blockquote className="intake-learner-note"><span>交入原话</span><p>{metadata.learnerNote}</p></blockquote>}
      {metadata.extraction.status !== 'pending' && Boolean(metadata.extraction.paperProcess?.length) &&
            <PaperOverlayReview key={`${metadata.id}.${metadata.revision}`} path={`/materials/${encodeURIComponent(metadata.id)}/paper-process`}/>}
      {isPhotoMaterial && pageCount !== null && pageCount >= 1 && (<div className="intake-pages" aria-label="分页原图">
          <div className="intake-pages-strip" role="group" aria-label="切换页面">
            {Array.from({ length: pageCount }, (_, index) => index + 1).map((page) => {
                const extraction = pageExtractions.find(item => item.page === page);
                const status = extraction?.status ?? (pageCount === 1 ? singlePageFallbackStatus : 'pending');
                const pageQuestionCount = extraction?.questionCount ?? (pageCount === 1 ? initialQuestionCards.length : undefined);
                const label = pageCount > 1 ? `第 ${page} 页` : '原图';
                return (<button key={page} type="button" className={`intake-page-tab${page === currentPage ? ' is-active' : ''}`} aria-pressed={page === currentPage} aria-label={`${label}（${pageStatusLabel(status, pageQuestionCount)}）`} onClick={() => setActivePage(page)}>
                  <span className="intake-page-tab-no">{label}</span>
                  <span className={`intake-page-status is-${status}`}>{pageStatusLabel(status, pageQuestionCount)}</span>
                </button>);
            })}
          </div>
          <div className="intake-page-preview">
            {!pageImageFailed.has(currentPage) ? (<img key={currentPage} src={pageCount > 1
                    ? `/api/materials/${encodeURIComponent(metadata.id)}/pages/${currentPage}/original`
                    : `/api/materials/${encodeURIComponent(metadata.id)}/original`} alt={`试卷第 ${currentPage} 页原图`} onError={() => setPageImageFailed(current => new Set(current).add(currentPage))}/>) : (<p className="intake-page-fallback">第 {currentPage} 页原图暂时无法预览，可点右上角「下载原件」查看。</p>)}
          </div>
          <div className="intake-page-meta">
            {retryablePages.has(currentPage) && (<button type="button" className="tonal-button" disabled={retryingPage !== null || retryVisionBusy} onClick={() => void retryVisionPage(currentPage)}>
                {retryingPage === currentPage ? `正在重试第 ${currentPage} 页…` : `重试第 ${currentPage} 页`}
              </button>)}
            {isPhotoMaterial && (pageCount ?? 1) < 6 && (<>
                <input ref={appendInput} type="file" accept=".png,.jpg,.jpeg,.webp,.heic,.heif,.avif,.tif,.tiff" multiple hidden onChange={event => {
                    const files = Array.from(event.target.files ?? []);
                    event.target.value = '';
                    void appendPages(files);
                }}/>
                <button type="button" className="text-button" disabled={appendBusy} onClick={() => appendInput.current?.click()}>
                  {appendBusy ? '正在加页…' : `继续拍卷面或草稿（还可加 ${6 - (pageCount ?? 1)} 页）`}
                </button>
              </>)}
          </div>
          {appendError && <p className="error-text" role="alert">{appendError}</p>}
          {pageRetryError && (<p className="error-text" role="alert">{pageRetryError}</p>)}
        </div>)}
      <p className="intake-extraction-status" role="status">
        <span className="intake-badge">{extractionStatusLabel(metadata)}</span>
        {metadata.extraction.status === 'pending' && (<span>{pollPaused ? '自动更新已暂停。' : '识别结果会在这里更新。'}也可稍后从<a href="/materials">材料列表</a>回来查看。</span>)}
      </p>
      {canEnableLearning && <div className="intake-retry-vision">
        <button className="tonal-button" type="button" disabled={enableLearningBusy} onClick={() => void enableLearning()}>
          {enableLearningBusy ? '正在更新…' : '用于学习并识别'}
        </button>
        <p className="field-help">{metadata.fullText?.trim() || !isScan
            ? '开放现有文字供教学及获准的后台教研使用。'
            : visionRecipient ? `将按学习用途把原件交给 ${visionRecipient} 识别。`
                : visionRecipient === '' ? '当前没有可用的视觉模型，仍可回看原件或手工补充。' : '由当前视觉识别路由处理。'}</p>
        {enableLearningError && <p className="error-text" role="alert">{enableLearningError}</p>}
      </div>}
      {isScan && !metadata.fullText?.trim() && <>
        <button type="button" className="text-button" onClick={() => void copyPageAnchor(currentPage)}>复制第 {currentPage} 页出处</button>
        {pageAnchorStatus && <p role="status">{pageAnchorStatus}</p>}
        {passageNotice?.degraded && <p role="status">已定位到原件第 {currentPage} 页。</p>}
      </>}
      {metadata.canRetryVision && (<div className="intake-retry-vision">
          <button className="tonal-button" type="button" disabled={retryVisionBusy} onClick={() => void retryVision()}>
            {retryVisionBusy ? '正在重新排队…' : '重新用视觉模型识别'}
          </button>
          {retryVisionError && <p className="error-text" role="alert">{retryVisionError}</p>}
        </div>)}
      {error && <p className="error-text" role="alert">{error}</p>}
      {(pollPaused || error) && <button className="text-button" onClick={() => setRefresh(n => n + 1)}>刷新状态</button>}
      {questionCardsFirst ? null : questionCards}
      {metadata.extraction.status === 'failed' && !canEnableLearning && (<p className="error-text" role="alert">
          没有自动抽取到文字：{metadata.extraction.error ?? '原因未记录。'} 原件仍然保存，可以在下面手动补充。
        </p>)}
      {metadata.extraction.warnings.map((warning) => (<p key={warning} className="intake-warning">
          {warning}
        </p>))}
      {metadata.extraction.status !== 'pending' && metadata.fullText !== null && (<Disclosure className="intake-details" defaultOpen={metadata.characterCount <= 4000} summary={`完整文字 · ${metadata.characterCount} 字`}>
          {passageHidden && (<p className="intake-warning" role="status">这条出处已被撤回或不再可用，原文内容不再可见。</p>)}
          {passageNotice && !passageHidden && (<p className="intake-passage-banner" role="status">
              {passageNotice.degraded
                    ? `出处定位已降级${passageNotice.degradationReason ? `：${passageNotice.degradationReason}` : '，已跳到最接近的位置。'}`
                    : '已定位到引文出处。'}
              {passageNotice.staleRevision ? ` 引文锚定在旧版本${passageNotice.latestRev ? `，最新为 v${passageNotice.latestRev}` : ''}。` : ''}
            </p>)}
          <button type="button" className="text-button" aria-pressed={plainSelection} onClick={() => setPlainSelection(value => !value)}>
            {plainSelection ? '显示排版' : '按原文选段'}
          </button>
          <div ref={fulltextRef} className="intake-fulltext formatted-reply" data-ask-scope data-source-id={metadata.id} data-page-rev={metadata.revision}>
            {plainSelection ? <div style={{ whiteSpace: 'pre-wrap' }}>{metadata.fullText}</div> : <MathText text={metadata.fullText}/>}
          </div>
          <SelectionAskBar pageTitle={metadata.title} defaultRev={metadata.revision} materialText={metadata.fullText}
            materialPurpose={canEnableLearning ? 'save_only' : metadata.purposePreset === 'turn_only' ? 'turn_only' : metadata.teaching ? 'learning' : 'private'}
            onEnableLearning={canEnableLearning && !enableLearningBusy ? () => void enableLearning() : undefined}
            onAnnotate={() => setAnnotationSeq(n => n + 1)}/>
        </Disclosure>)}
      {annotations.length > 0 && (<Disclosure className="intake-details" summary={`我的批注与划重点 · ${annotations.length} 条`}>
          <ul className="intake-annotation-list">
            {annotations.map(item => (<li key={item.annotationId}>
                <button type="button" className="intake-annotation-jump" onClick={() => { const root = fulltextRef.current; if (root)
                scrollToQuote(root, { quote: item.quote, start: item.start, end: item.end, occurrenceIndex: item.occurrenceIndex }); }}>
                  <span className="intake-annotation-kind">{item.kind === 'note' ? '批注' : '划重点'}</span>
                  <span className="intake-annotation-quote">{item.quote.length > 60 ? `${item.quote.slice(0, 60)}…` : item.quote}</span>
                </button>
                {item.note && <p className="intake-annotation-note">{item.note}</p>}
                <button type="button" className="text-button intake-annotation-delete" onClick={() => void api('/bus/annotations', { method: 'POST', body: { ref: item.ref, sourceId: metadata.id, requestId: `ann_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`, annotationId: item.annotationId, delete: true } }).then(() => setAnnotationSeq(n => n + 1)).catch(() => undefined)}>删除</button>
              </li>))}
          </ul>
        </Disclosure>)}
      {metadata.truncated && <p className="field-help">材料卡片只显示前 4000 字，完整文字和原件都在这里。</p>}
      {metadata.backgroundResearch && <div className="intake-research">
        <label>
          <input type="checkbox" checked={metadata.backgroundResearch !== 'private'} disabled={researchBusy || correctionBusy || metadata.backgroundResearch === 'all'} onChange={event => void changeResearch(event.target.checked)}/> 允许后台使用更正文字
        </label>
        <p className="field-help">{metadata.backgroundResearch === 'all'
                ? '这份原件已设置为全部用途。'
                : '后台可用你保存的更正文字整理学习观察。'}</p>
        {researchBusy && <p className="field-help" role="status">正在更新用途…</p>}
        {researchError && <p className="error-text" role="alert">{researchError}</p>}
      </div>}
      <button className="text-button intake-correction-toggle" type="button" onClick={() => {
            if (!correctionOpen)
                setCorrectionText(metadata.fullText ?? '');
            setCorrectionOpen((open) => !open);
            setCorrectionError('');
        }}>
        {metadata.extraction.status === 'corrected' ? '再更正文字' : '手动补充或更正文字'}
      </button>
      {correctionOpen && (<form className="intake-correction" onSubmit={(event) => void saveCorrection(event)}>
          <textarea value={correctionText} disabled={correctionBusy} rows={8} onChange={(event) => setCorrectionText(event.target.value)} placeholder={metadata.extraction.status === 'failed' ? '在这里写下或粘贴可用文字。' : '改成你认为准确的文字。'}/>
          {correctionError && <p className="error-text" role="alert">{correctionError}</p>}
          <div className="dialog-actions">
            <button type="button" className="text-button" disabled={correctionBusy} onClick={() => setCorrectionOpen(false)}>
              取消
            </button>
            <button className="primary-button" disabled={correctionBusy || researchBusy || !correctionText.trim()}>
              {correctionBusy ? '保存中…' : '保存更正'}
            </button>
          </div>
        </form>)}
      {erase && <div className="intake-danger-zone">
        <EraseOriginal id={id} revision={metadata.revision} onConfirmed={erase}/>
      </div>}
    </section>);
}

