/**
 * 会话 SSE 的共用生命周期：可见性暂停/恢复、pagehide/pageshow、断线重连、
 * 终止态与已退役轮次。EventSource 地址、帧处理、撤权绑定等业务细节留在调用侧。
 */
export type SessionStreamListen = (type: string, handler: (event: MessageEvent<string>) => void) => void;

export interface SessionStreamOptions {
  /** 建立一条新的 EventSource；仅在页面可见且未终止时调用。 */
  readonly open: () => EventSource;
  /** 传输错误后的重连延迟（毫秒）：伴侣 1s，随堂讲师 2s。 */
  readonly reconnectDelayMs: number;
  /** 为一条新连接注册帧处理器，返回连接关闭前的清理函数。 */
  readonly attach: (stream: EventSource, listen: SessionStreamListen) => (() => void) | void;
  /** 传输错误拆线后的业务回调；serverClosed 表示服务端已主动关闭该连接。 */
  readonly onTransportError?: ((stream: EventSource, serverClosed: boolean) => void) | undefined;
}

export interface SessionStream {
  /** 已终止或已卸载：不会再有帧，也不会再重连。 */
  isClosed(): boolean;
  isRetired(turnId: string): boolean;
  retire(turnId: string): void;
  /** 安装可见性/页面生命周期监听并立即连接。重复调用无副作用。 */
  start(): void;
  /** 终止本次生命周期：关闭连接且不再重连，直到调用侧重新挂载。 */
  terminate(): void;
  /** 卸载：终止并移除全部全局监听。 */
  dispose(): void;
}

type BoundListener = { stream: EventSource; type: string; handler: EventListener };

export function createSessionStream(options: SessionStreamOptions): SessionStream {
  let closed = false;
  let started = false;
  let source: EventSource | undefined;
  let detach: (() => void) | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let listeners: BoundListener[] = [];
  const retiredTurns = new Set<string>();

  const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

  const disconnect = () => {
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    for (const { stream, type, handler } of listeners) stream.removeEventListener(type, handler);
    listeners = [];
    const cleanup = detach;
    detach = undefined;
    cleanup?.();
    source?.close();
    source = undefined;
  };

  const connect = () => {
    disconnect();
    if (closed || !visible()) return;
    const stream = options.open();
    source = stream;
    const listen: SessionStreamListen = (type, handler) => {
      const listener = handler as EventListener;
      listeners.push({ stream, type, handler: listener });
      stream.addEventListener(type, listener);
    };
    detach = options.attach(stream, listen) ?? undefined;
    stream.onerror = () => {
      if (closed || source !== stream) return;
      const serverClosed = stream.readyState === EventSource.CLOSED;
      disconnect();
      options.onTransportError?.(stream, serverClosed);
      if (closed) return;
      reconnectTimer = setTimeout(connect, options.reconnectDelayMs);
    };
  };

  const onVisibility = () => (visible() ? connect() : disconnect());
  const onPageHide = () => disconnect();
  const onPageShow = () => connect();

  return {
    isClosed: () => closed,
    isRetired: turnId => retiredTurns.has(turnId),
    retire: turnId => {
      retiredTurns.add(turnId);
    },
    start() {
      if (started || closed) return;
      started = true;
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
      if (typeof window !== 'undefined') {
        window.addEventListener('pagehide', onPageHide);
        window.addEventListener('pageshow', onPageShow);
      }
      connect();
    },
    terminate() {
      closed = true;
      disconnect();
    },
    dispose() {
      closed = true;
      disconnect();
      started = false;
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('pageshow', onPageShow);
      }
    },
  };
}
