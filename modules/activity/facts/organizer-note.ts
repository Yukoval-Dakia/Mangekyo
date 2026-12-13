import { defineFact } from '@mangekyo/kernel';
import { organizerNote, type OrganizerNote } from './organizer/note.ts';

export default defineFact<OrganizerNote>({
  type: 'activity.organizerNote', schema: { parse: organizerNote },
  correctableFields: () => ['/title', '/markdown', '/source'],
});
