import { defineFact } from '@mangekyo/kernel';
import { classroomFact, classroomType } from '../views/classroom-values.ts';

export default defineFact({type:classroomType,schema:{parse:classroomFact}});
