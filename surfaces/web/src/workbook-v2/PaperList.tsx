import { PageTitle, ReadState, useResource } from '../workspace';
import '../workbook.css';

type PaperSummary = {
  readonly id: string;
  readonly title: string;
  readonly questionCount: number;
  readonly sourceTitle?: string | null;
  readonly attemptCount: number;
  readonly lastAttemptAt?: string | null;
  readonly savedAt: string;
};

function dateLabel(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
}

export function PaperList({ embedded = false }: { embedded?: boolean }) {
  const papers = useResource<PaperSummary[]>('/papers');
  return (
    <>
      {embedded ? <h2>我的试卷</h2> : <PageTitle title="我的试卷" />}
      <div className="workbook-list-actions">
        <a className="m3-btn m3-btn--filled m3-btn--sm" href="/papers/new">新建试卷</a>
        {embedded ? <a className="m3-btn m3-btn--tonal m3-btn--sm" href="/review">错题本</a> : (
          <>
            <a className="m3-btn m3-btn--tonal m3-btn--sm" href="/materials?view=iqdb">从题库选题</a>
            <a className="m3-btn m3-btn--tonal m3-btn--sm" href="/materials/workspace?kind=question">同伴存入的题目</a>
          </>
        )}
        <a className="m3-btn m3-btn--tonal m3-btn--sm" href="/papers/issued">打印纸卷</a>
      </div>
      <ReadState resource={papers} />
      {papers.data && (
        <div className="workbook-list">
          {papers.data.map((paper) => (
            <a key={paper.id} className="workbook-card" href={`/papers/${encodeURIComponent(paper.id)}`}>
              <span className="workbook-card-main">
                <strong>{paper.title}</strong>
                <small>
                  {paper.questionCount} 题
                  {paper.sourceTitle ? ` · 来源：${paper.sourceTitle}` : ''}
                  {paper.attemptCount ? ` · 已作答 ${paper.attemptCount} 次` : ''}
                </small>
              </span>
              <span className="workbook-card-meta">
                <strong>{paper.attemptCount ? '回看作答' : '开始作答'}</strong>
                <small>{dateLabel(paper.lastAttemptAt ?? paper.savedAt)}</small>
              </span>
            </a>
          ))}
          {!papers.data.length && (
            <div className="empty">
              <h2>还没有试卷</h2>
              <p>从任意学科自由组题，保存后可以反复练习。</p>
            </div>
          )}
        </div>
      )}
    </>
  );
}
