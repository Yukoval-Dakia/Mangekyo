/**
 * 全站 window 原生 CustomEvent 的统一声明与派发原语。
 *
 * 事件仍以原生 CustomEvent 派发，事件名保持为外部可监听的字符串常量；
 * 无载荷事件不附带 detail，与手写 `new CustomEvent(name)` 完全一致。
 */
export type WindowEvent<TDetail = void> = {
  readonly name: string;
  readonly dispatch: (detail: TDetail) => boolean;
};

export function defineWindowEvent<TDetail = void>(name: string): WindowEvent<TDetail> {
  const dispatch = (detail?: TDetail): boolean =>
    window.dispatchEvent(
      detail === undefined ? new CustomEvent(name) : new CustomEvent<TDetail>(name, { detail }),
    );
  return Object.freeze({ name, dispatch });
}
