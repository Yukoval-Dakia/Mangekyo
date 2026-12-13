import { useEffect, useEffectEvent, useState } from 'react';
import { ConnectedGroup, isImeComposing, type ConnectedOption } from './ui';

export function WorkspaceFilters({ label, category, query, options, onChange, disabled = false }: {
  label: string; category: string; query: string; options: ConnectedOption[]; disabled?: boolean;
  onChange: (category: string, query: string) => void;
}) {
  const [search, setSearch] = useState(query);
  const [composing, setComposing] = useState(false);
  const apply = useEffectEvent(() => onChange(category, search.trim()));
  useEffect(() => {
    if (composing || disabled || search.trim() === query) return;
    const timer = setTimeout(apply, 300);
    return () => clearTimeout(timer);
  }, [search, query, composing, disabled]);

  return (
    <div className="field" role="search" style={{ minWidth: 0 }} aria-label={label}>
      <input type="search" aria-label={label} placeholder={label} maxLength={120} value={search} disabled={disabled}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={e => {
          setSearch(e.currentTarget.value);
          setComposing(false);
        }}
        onChange={e => {
          if (isImeComposing(e.nativeEvent as InputEvent)) setComposing(true);
          setSearch(e.currentTarget.value);
        }} />
      <ConnectedGroup ariaLabel="类别" size="sm" roving value={category}
        options={disabled || composing ? options.map(option => ({ ...option, disabled: true })) : options}
        onChange={next => onChange(next, search.trim())} />
      {search && <button type="button" className="text-button" disabled={disabled || composing} onClick={() => {
        setSearch('');
        onChange(category, '');
      }}>清除搜索</button>}
    </div>
  );
}
