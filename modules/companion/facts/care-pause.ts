import { defineFact } from '@mangekyo/kernel';
import { carePauseValue } from './care/pause.ts';

export default defineFact({ type: 'companion.carePause', schema: { parse: carePauseValue } });
