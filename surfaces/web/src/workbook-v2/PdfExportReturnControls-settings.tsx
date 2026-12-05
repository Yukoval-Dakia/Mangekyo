import { useState } from 'react';
import { Button } from '../ui';

export function PdfReturnShortcutSettings() {
  const [base, setBase] = useState(() => window.location.origin);
  const [template, setTemplate] = useState('');
  const url = URL.canParse(base) ? new URL(base) : null;
  const valid = url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
    url.pathname === '/' && !url.search && !url.hash;
  return <section className="settings-section" aria-labelledby="pdf-shortcut-title">
    <h3 id="pdf-shortcut-title">iPad 快捷指令</h3>
    <p className="field-help">在 iPad 的「快捷指令」中设置纸卷回传和材料盲投，之后直接从分享菜单发送。</p>
    <label className="field"><span>局域网或 Tailscale 地址</span>
      <input type="url" value={base} onChange={event => { setBase(event.target.value); setTemplate(''); }}/></label>
    <Button variant="tonal" size="sm" disabled={!valid} onClick={() => {
      if (!valid) return;
      setTemplate([
        '共用设置',
        '在 iPad 本地建一个私人快捷指令「Mangekyō 令牌」，在「文本」动作里填入一次服务访问令牌，添加「停止并输出」返回该文本。请将这条指令保留为私有。两条上传指令都调用它一次，将结果设为变量 MANGEKYO_ACCESS_TOKEN。',
        '下文的 [MANGEKYO_ACCESS_TOKEN]、[watermark]、[reviewUrl] 和 [SHA-256] 都用快捷指令变量插入。',
        `两条上传指令都先用「获取 URL 内容」GET ${url.origin}/api/lifecycle，标头 Authorization = Bearer [MANGEKYO_ACCESS_TOKEN]。将返回字典的 watermark 保存为变量。`,
        '',
        '交回 Mangekyō（PDF 或整页照片）',
        '启用「在共享表单中显示」，接收 PDF、图像或文件。每次提交一份 PDF 或一张带四角定位标记的完整卷面照片。',
        `用「获取 URL 内容」POST ${url.origin}/api/papers/return-pdf。`,
        '标头 Authorization = Bearer [MANGEKYO_ACCESS_TOKEN]，X-Deletion-Watermark = [watermark]，Content-Type = application/octet-stream。',
        '请求正文选「文件」，使用原始快捷指令输入。',
        `收到成功回执后用「显示通知」提示已交回，再从返回字典取得 reviewUrl。把 ${url.origin} 和 [reviewUrl] 拼接，用「打开 URL」在已登录该地址的浏览器中进入纸面复盘。`,
        '',
        '盲投 Mangekyō（交入原卷并排队识别）',
        '启用「在共享表单中显示」，每次接收一个 PDF、PNG 或 JPEG 文件。HEIC 照片可先转换为 JPEG。',
        '对原始快捷指令输入使用「生成哈希」，选择 SHA-256。重传同一个文件时使用同一份原始字节。',
        `用「获取 URL 内容」POST ${url.origin}/api/papers/blind-drop。`,
        '标头 Authorization = Bearer [MANGEKYO_ACCESS_TOKEN]，X-Deletion-Watermark = [watermark]，X-Request-Id = [SHA-256]，Content-Type = application/octet-stream。',
        '请求正文选「文件」，使用计算哈希时的同一个输入。收到成功回执后用「显示通知」提示原卷已交入，可在 Mangekyō 核对识别结果。',
      ].join('\n'));
    }}>生成设置步骤</Button>
    {template && <label className="field"><span>快捷指令安装步骤</span>
      <textarea rows={9} readOnly value={template} onFocus={event => event.currentTarget.select()}/></label>}
  </section>;
}
