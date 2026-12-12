import { artifactRequiresSubmission, compileArtifact } from './compiler.ts';

// Concept pages have no host logic or submission handler. Recheck after transport and frame projection.
export function compileConceptArtifact(raw: unknown) {
  try {
    const result = compileArtifact(raw);
    if (!result.ok || result.view.interaction !== undefined || artifactRequiresSubmission(result.view)) return undefined;
    const { view } = result;
    if (view.version === 2) return view;
    return view.sections.every(section => section.nodes.every(node =>
      node.kind === 'text' || node.kind === 'range' || node.kind === 'curve'
      || (node.kind === 'scene' && node.objects.every(object => object.kind !== 'stepTarget')),
    )) ? view : undefined;
  } catch {
    // Malformed legacy v2 fields can fail inside normalization before a result is available.
    return undefined;
  }
}
