import { PageTitle } from './workspace';
import { RetentionPosttests } from './retention-posttests';
import { TodayActivity, type ActivityRef, type Duration } from './today-pack';
import { VocabRehearsal } from './today-v2/VocabRehearsal';
import './today.css';

type Mode = 'any' | 'one-hand' | 'voice';

export function todayActivityRef(params: URLSearchParams): ActivityRef | null {
  const kind = params.get('kind');
  const id = params.get('id');
  const rev = Number(params.get('rev'));
  return (kind === 'pack' || kind === 'activity' || kind === 'vocab') && id && Number.isSafeInteger(rev) && rev > 0
    ? { kind, id, rev }
    : null;
}

export function Today() {
  const params = new URLSearchParams(location.search);
  const selected = params.get('posttest');
  if (selected !== null) {
    return (
      <>
        <PageTitle title="今天" />
        <RetentionPosttests selected={selected} />
      </>
    );
  }
  const mode: Mode =
    params.get('mode') === 'one-hand' ? 'one-hand' : params.get('mode') === 'voice' ? 'voice' : 'any';
  const requestedDuration = params.get('duration');
  const duration: Duration | undefined =
    requestedDuration === '3min' || requestedDuration === '5min' || requestedDuration === '15min' || requestedDuration === '30min+' || requestedDuration === '45min+'
      ? requestedDuration
      : undefined;
  const ref = todayActivityRef(params);
  if (ref?.kind === 'vocab') return <VocabRehearsal {...ref} mode={mode} duration={duration} />;
  if (ref) return <TodayActivity refValue={ref} mode={mode} duration={duration} />;
  return (
    <>
      <PageTitle title="今天" />
      <RetentionPosttests />
    </>
  );
}
