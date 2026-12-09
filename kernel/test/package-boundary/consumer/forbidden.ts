// @ts-expect-error Domain packages must not depend on the kernel runtime package.
import type { Db } from '@mangekyo/kernel/db';

// @ts-expect-error The declaration entry does not expose the host connection.
import type { Db as RootDb } from '@mangekyo/kernel';
// The host API entry is the supported surface for host assemblies that need the Db connection.
import type { Db as HostDb } from '@mangekyo/kernel/host-api';

export const forbiddenDatabase: Db | RootDb | HostDb | undefined = undefined;
