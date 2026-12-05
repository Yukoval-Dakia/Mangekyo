import { isStorable, recordParser } from './validation.ts';

const invalidDiagram = () => new Error('图形作答区的题位、线段或标签无效。');
const record = recordParser(invalidDiagram);

function coordinate(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw invalidDiagram();
  return value === 0 ? 0 : value;
}

/** Public geometry in slot-relative coordinates, with the origin at the top left. */
export function workbookDiagramOverlay(value: unknown) {
  const row = record(value);
  const { slotId, lines, labels } = row;
  if (Object.keys(row).some(key => key !== 'slotId' && key !== 'lines' && key !== 'labels') ||
      typeof slotId !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$/.test(slotId) ||
      !Array.isArray(lines) || lines.length > 300 || !Array.isArray(labels) || labels.length > 100 ||
      (!lines.length && !labels.length)) throw invalidDiagram();
  return {
    slotId,
    lines: lines.map((line): readonly [number, number, number, number] => {
      if (!Array.isArray(line) || line.length !== 4) throw invalidDiagram();
      const [x, y, endX, endY] = line;
      return [coordinate(x), coordinate(y), coordinate(endX), coordinate(endY)];
    }),
    labels: labels.map(value => {
      const label = record(value);
      const { x, y, text } = label;
      if (Object.keys(label).length !== 3 || typeof text !== 'string' || !text.trim() || text.length > 60 ||
          !isStorable(text) || /[\p{Cc}\u2028\u2029]/u.test(text)) throw invalidDiagram();
      return { x: coordinate(x), y: coordinate(y), text };
    }),
  };
}

export type WorkbookDiagramOverlay = ReturnType<typeof workbookDiagramOverlay>;
