import { defineFact } from '@mangekyo/kernel';
import { artifactMount } from '../views/artifact.ts';
export default defineFact({ type: 'content.mountedArtifact', schema: { parse: artifactMount } });
