import { Component, type ErrorInfo, type ReactNode } from 'react';
import { formatLearnerError } from '../api';

export interface ErrorBoundaryProps {
  readonly children: ReactNode;
  readonly scope?: 'root' | 'page' | 'drawer' | 'card';
  readonly resetKey?: string | number | undefined;
  readonly title?: string | undefined;
  readonly onNavigateHome?: (() => void) | undefined;
  readonly fallback?: ReactNode | undefined;
}

interface ErrorBoundaryState {
  readonly error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[mangekyo:error-boundary]', this.props.scope ?? 'page', error.message, info.componentStack?.slice(0, 300));
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleRetry = () => {
    this.setState({ error: null });
  };

  private handleHome = () => {
    this.setState({ error: null });
    if (this.props.onNavigateHome) {
      this.props.onNavigateHome();
    } else if (typeof window !== 'undefined') {
      window.location.assign('/');
    }
  };

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;

    const scope = this.props.scope ?? 'page';
    const compact = scope === 'card' || scope === 'drawer';
    const heading = this.props.title ?? (compact ? '这部分内容刚才开小差了' : '页面刚才开小差了');
    const summary = formatLearnerError(error, '这部分展示遇到了临时问题，不会影响你已经保存的学习记录。');

    return (
      <section
        className={`m3-error-boundary m3-error-boundary--${scope}`}
        role="alert"
        aria-live="assertive"
      >
        <div className="m3-error-boundary-copy">
          <h2 className="m3-error-boundary-title">{heading}</h2>
          <p className="m3-error-boundary-desc">{summary}</p>
        </div>
        <div className="m3-error-boundary-actions">
          <button type="button" className="m3-btn m3-btn--filled m3-btn--sm" onClick={this.handleRetry}>
            重试
          </button>
          {scope !== 'card' && (
            <button type="button" className="m3-btn m3-btn--tonal m3-btn--sm" onClick={this.handleHome}>
              返回首页
            </button>
          )}
        </div>
        <details className="m3-error-boundary-details">
          <summary>技术细节</summary>
          <p>{error.name || 'Error'}: {(error.message || '渲染异常').slice(0, 240)}</p>
        </details>
      </section>
    );
  }
}

export { ErrorBoundary as SurfaceErrorBoundary };
