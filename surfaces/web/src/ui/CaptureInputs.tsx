import { useRef } from 'react';
import { Icon } from '../icons';
import { Button } from './Button';

export const captureFileLimit = 25 * 1024 * 1024;

export function CaptureInputs({ disabled, onFiles, documents }: {
  disabled: boolean; onFiles: (files: File[]) => void; documents?: { accept: string; selected: number };
}) {
  const camera = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  function select(input: HTMLInputElement) {
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length && !disabled) onFiles(files);
  }
  return <>
    <Button variant="tonal" size="sm" icon={<Icon name="document" />} disabled={disabled} onClick={() => camera.current?.click()}>
      {documents ? '拍照' : '拍回纸卡'}
    </Button>
    <Button variant="tonal" size="sm" icon={<Icon name="plus" />} disabled={disabled} onClick={() => picker.current?.click()}>
      {documents ? documents.selected ? `已选 ${documents.selected} 份` : '选图 / PDF' : '选择图片'}
    </Button>
    <input ref={camera} type="file" hidden accept="image/*" capture="environment" multiple={!!documents}
      onChange={e => select(e.target)} />
    <input ref={picker} type="file" hidden accept={documents?.accept ?? 'image/*'} multiple={!!documents}
      onChange={e => select(e.target)} />
  </>;
}
