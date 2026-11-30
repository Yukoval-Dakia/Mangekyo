type PrintQuestion = { readonly sharedMaterials?: readonly unknown[] };

type Material = { readonly text: readonly string[]; readonly source?: string; readonly title?: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function readMaterials(question: PrintQuestion): Material[] {
  return (question.sharedMaterials ?? []).flatMap(input => {
    const material = record(input);
    if (!Array.isArray(material?.pieces)) return [];
    const text = material.pieces.flatMap(piece => {
      const value = record(piece)?.text;
      return typeof value === 'string' && value.trim() ? [value.trim()] : [];
    });
    if (!text.length) return [];
    const source = record(material.source);
    const anchors = material.pieces.map(piece => record(piece)?.blockId ?? null);
    return [{ text, ...(typeof material.title === 'string' ? { title: material.title } : {}),
      ...(typeof source?.id === 'string' && source.type !== 'activity.textMaterial' && Number.isSafeInteger(source.rev) ? { source: JSON.stringify([source.id, source.rev, anchors]) } : {}) }];
  });
}

function sameMaterials(a: readonly Material[], b: readonly Material[]): boolean {
  return a.length === b.length && a.every((left, index) => {
    const right = b[index]!;
    return (left.source !== undefined && left.source === right.source) || left.text.join('\n') === right.text.join('\n');
  });
}

export function groupPrintQuestions<T extends PrintQuestion>(questions: readonly T[]) {
  const groups: { start: number; questions: T[]; materials: Material[] }[] = [];
  for (const [index, question] of questions.entries()) {
    const materials = readMaterials(question);
    const previous = groups.at(-1);
    if (previous && materials.length && sameMaterials(materials, previous.materials)) previous.questions.push(question);
    else groups.push({ start: index, questions: [question], materials });
  }
  return groups;
}
