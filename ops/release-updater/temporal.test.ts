import { expect, it } from 'vitest';
import { httpStatusFor } from './runtime.ts';
import { currentBuildOf, isPinnedBehavior, needsHandOff, pinnedBuildOf } from './temporal.ts';

// Shapes captured from the live SDK (Temporal 1.26): describe().raw.workflowExecutionInfo.versioningInfo
// carries a numeric protobuf enum (1 = PINNED) plus deploymentVersion; routingConfig only has currentVersion.
const DEP = 'mangekyo-studio-01M86RRXP00J62SMG5KEAPP27P';
const live = { behavior: 1, version: `${DEP}.dev-old`, deploymentVersion: { buildId: 'dev-old', deploymentName: DEP }, revisionNumber: '15' };

it('pinnedBuildOf reads the live SDK shape and never blocks on runs that follow the current version', () => {
  expect(isPinnedBehavior(1)).toBe(true);
  expect(isPinnedBehavior('VERSIONING_BEHAVIOR_PINNED')).toBe(true);
  expect(isPinnedBehavior('PINNED')).toBe(true);
  expect(isPinnedBehavior(2)).toBe(false);
  expect(pinnedBuildOf(live)).toBe('dev-old');
  expect(pinnedBuildOf({ ...live, behavior: 'VERSIONING_BEHAVIOR_PINNED', pinnedVersion: `${DEP}.dev-old`, deploymentVersion: undefined })).toBe('dev-old');
  expect(pinnedBuildOf({ behavior: 1, pinnedVersion: `${DEP}.0.14.2-abc` })).toBe('0.14.2-abc');
  expect(pinnedBuildOf({ behavior: 1, version: `${DEP}.0.14.2-abc` }, DEP)).toBe('0.14.2-abc');
  expect(pinnedBuildOf({ ...live, versioningOverride: { autoUpgrade: true, behavior: 'VERSIONING_BEHAVIOR_AUTO_UPGRADE' } })).toBeNull();
  expect(pinnedBuildOf({ ...live, versioningOverride: { autoUpgrade: false, behavior: 2 } })).toBeNull();
  expect(pinnedBuildOf({ ...live, behavior: 2 })).toBeNull();
  expect(pinnedBuildOf({ ...live, version: `${DEP}.__unversioned__`, deploymentVersion: undefined })).toBeNull();
  expect(pinnedBuildOf(undefined)).toBeNull();
});

it('currentBuildOf extracts the bare build id from currentVersion and tolerates older/unversioned servers', () => {
  expect(currentBuildOf({ currentVersion: `${DEP}.dev-new`, currentDeploymentVersion: { buildId: 'dev-new', deploymentName: DEP } }, DEP)).toBe('dev-new');
  expect(currentBuildOf({ currentVersion: '__unversioned__' }, DEP)).toBe('');
  expect(currentBuildOf({ currentVersionBuildID: 'dev-legacy' }, DEP)).toBe('dev-legacy');
  expect(currentBuildOf({ currentVersion: `${DEP}.__unversioned__`, currentDeploymentVersion: { buildId: 'dev-x', deploymentName: DEP } }, DEP)).toBe('dev-x');
  expect(currentBuildOf({ currentVersion: 'other-deployment.dev-x' }, DEP)).toBe('');
  expect(currentBuildOf(undefined, DEP)).toBe('');
});

it('needsHandOff reads describe() raw shapes and skips runs that already follow the current version', () => {
  expect(needsHandOff({ raw: { workflowExecutionInfo: { versioningInfo: live } } })).toBe(true);
  expect(needsHandOff({ raw: { versioningInfo: live } })).toBe(true);
  // a Continue-As-New re-pins to the build that ran it, but the auto-upgrade override (once set) is what we look for
  expect(needsHandOff({ raw: { workflowExecutionInfo: { versioningInfo: { ...live, versioningOverride: { autoUpgrade: true } } } } })).toBe(false);
  expect(needsHandOff({ raw: { workflowExecutionInfo: { versioningInfo: { ...live, behavior: 2 } } } })).toBe(false);
  expect(needsHandOff(null)).toBe(false);
});

it('unregistered releases answer 404 while unverified packages stay 422', () => {
  expect(httpStatusFor('release_not_registered')).toBe(404);
  expect(httpStatusFor('release_unverified')).toBe(422);
  expect(httpStatusFor('update_in_progress')).toBe(409);
  expect(httpStatusFor('rollback_schema_incompatible')).toBe(409);
  expect(httpStatusFor('rollback_schema_unknown')).toBe(409);
  expect(httpStatusFor('schema_incompatible')).toBe(409);
  expect(httpStatusFor('temporal_not_registered')).toBe(503);
  expect(httpStatusFor('registry_corrupt')).toBe(503);
  expect(httpStatusFor('release_meta_invalid')).toBe(422);
  expect(httpStatusFor('assets_conflict')).toBe(422);
  expect(httpStatusFor('unknown_code')).toBe(500);
});
