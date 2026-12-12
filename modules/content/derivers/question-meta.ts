import { defineDeriver } from '@mangekyo/kernel';
import { gather, projectQuestionMeta, questionMetaDeriver, questionMetaMethodVersion } from '../views/question-meta-effects.ts';
import { questionMetaType } from '../views/question-state.ts';

export default defineDeriver({
  name: questionMetaDeriver,
  version: questionMetaMethodVersion,
  slot: questionMetaType,
  gather,
  derive: projectQuestionMeta,
});
