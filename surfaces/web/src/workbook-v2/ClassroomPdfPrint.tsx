import { useEffect, useState } from 'react';
import { api, isCarePauseTurn, type Session } from '../api';
import { roomApi, type Classroom } from '../classroom-contract';
import { ClassroomPrint } from '../classroom-print';
import { PdfExportButton } from './PdfExportReturnControls';

export function ClassroomPdfPrint({ id, preview }: { readonly id: string; readonly preview: boolean }) {
  const [eligible, setEligible] = useState(false);
  useEffect(() => {
    if (!preview) return;
    const controller = new AbortController();
    let request = 0;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      clearTimeout(timer);
      const current = ++request;
      if (document.hidden) return;
      try {
        const { classroom, session } = await api<{ classroom: Classroom; session: Session }>(roomApi(id) + '/print', {
          signal: controller.signal,
        });
        if (controller.signal.aborted || current !== request) return;
        setEligible(classroom.id === id && session.id === classroom.sessionId &&
          !classroom.carePause && !session.turns.some(isCarePauseTurn) &&
          classroom.steps.some(step => step.status === 'active' || step.status === 'presented'));
        if (classroom.status === 'active') timer = setTimeout(refresh, 12_000);
      } catch {
        if (!controller.signal.aborted && current === request) setEligible(false);
      }
    };
    void refresh();
    window.addEventListener('pageshow', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener('pageshow', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [id, preview]);
  return <>
    {preview && eligible && <div className="classroom-screen classroom-print-actions"><PdfExportButton classroomId={id} /></div>}
    <ClassroomPrint id={id} preview={preview} />
  </>;
}
