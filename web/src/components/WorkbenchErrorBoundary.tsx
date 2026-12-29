import { Component, type ComponentChildren } from 'preact';

interface WorkbenchErrorBoundaryProps {
  zh: boolean;
  resetKey: string;
  children: ComponentChildren;
}

interface WorkbenchErrorBoundaryState {
  error: Error | null;
}

function isChunkLoadFailure(err: Error): boolean {
  const msg = `${err.name} ${err.message}`;
  return /ChunkLoadError|Loading chunk|Failed to fetch dynamically imported module|Importing a module script failed/i.test(msg);
}

export class WorkbenchErrorBoundary extends Component<WorkbenchErrorBoundaryProps, WorkbenchErrorBoundaryState> {
  override state: WorkbenchErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): WorkbenchErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidUpdate(prevProps: WorkbenchErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const { zh } = this.props;
    const chunkErr = isChunkLoadFailure(error);
    return (
      <div class="workbench-frame" data-workbench-error-boundary style={{ padding: '24px' }}>
        <div class="inline-card" style={{ borderColor: 'var(--warn)', padding: '18px 20px', gap: '10px', maxWidth: '640px' }}>
          <strong style={{ fontSize: '15px' }}>
            {chunkErr
              ? (zh ? '检测到控制台已更新，当前页面需要刷新' : 'Dashboard assets updated — reload required')
              : (zh ? '当前工作台加载或渲染异常' : 'Workbench failed to load')}
          </strong>
          <div style={{ fontSize: '13px', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
            {chunkErr
              ? (zh
                  ? '服务端已发布新版静态资源，旧页面的按需分包已失效。点击下方按钮刷新即可恢复，不会影响正在运行的任务。'
                  : 'The server updated its static assets while this tab was open. Reloading restores the latest version without interrupting running tasks.')
              : error.message}
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '4px' }}>
            <button type="button" class="pill-btn primary" onClick={() => window.location.reload()}>
              {zh ? '刷新加载最新版本' : 'Reload Dashboard'}
            </button>
            {!chunkErr && (
              <button type="button" class="pill-btn" onClick={() => this.setState({ error: null })}>
                {zh ? '重试渲染' : 'Retry'}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}
