import { DialogHost } from '../ui/DialogHost';

export function HelpSheet({ onClose }: { onClose: () => void }) {
  return (
    <DialogHost open onClose={onClose} title="快捷键速查" className="help-dialog">
      <div className="help-columns help-quick-card">
        <section>
          <h3>全局与导航</h3>
          <ul>
            <li><kbd>⌘K</kbd> 打开快速搜索与 Copilot 命令</li>
            <li><kbd>⌘J</kbd> 呼出或收起学习同伴（Copilot）</li>
            <li><kbd>⌘/</kbd> 打开或关闭快捷键速查</li>
            <li><kbd>Esc</kbd> 逐层关闭最顶层浮层</li>
            <li><kbd>⌘</kbd> + <kbd>Enter</kbd> 发送消息或提交当前表单</li>
          </ul>
        </section>
        <section>
          <h3>分拣与预览</h3>
          <ul>
            <li><kbd>A</kbd> / <kbd>L</kbd> / <kbd>Z</kbd> 单键分拣（纳入 / 稍后 / 归档）</li>
            <li><kbd>⌘</kbd> + 悬停 编辑态预览关联卡片</li>
            <li><kbd>⌘Z</kbd> 撤销刚完成的可回退操作</li>
          </ul>
        </section>
      </div>
    </DialogHost>
  );
}
