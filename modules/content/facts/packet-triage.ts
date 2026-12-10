import { defineFact } from '@mangekyo/kernel';
import { packetTriageType, parsePacketTriageRecord } from '../views/packet-triage.ts';

export default defineFact({ type: packetTriageType, schema: { parse: parsePacketTriageRecord } });
