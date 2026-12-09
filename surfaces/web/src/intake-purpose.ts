import { remember, remembered } from './api';
import type { IntakeMetadata } from './intake';

const PURPOSE_STORAGE_KEY = 'today-v2:intake-default-purpose';
export type IntakePurpose = NonNullable<IntakeMetadata['purposePreset']> | 'ephemeral_24h';
export const purposePresets = {
  save_only: { label: '只我自己存着', privacy: '不给教研团读；原件仅本人可回看，不进入识别、教学或后台研究。' },
  learning: { label: '交给教研团一起学', privacy: '允许识别、教学、索引及获准的研究。' },
  turn_only: { label: '只聊这一轮', privacy: '本人可回看，绝不进后续上下文、检索、摘要、记忆、画像或备课。' },
  ephemeral_24h: { label: '阅后即焚（≤24h）', privacy: '独立加密临时载荷，用完、取消或最晚 24 小时自动粉碎，不进长期历史。' },
} satisfies Record<IntakePurpose, {label: string; privacy: string}>;
export const purposeChoices = Object.keys(purposePresets) as IntakePurpose[];
export const isTransientPurpose = (purpose: IntakePurpose) => purpose === 'turn_only' || purpose === 'ephemeral_24h';
export const purposeCapsuleLabel = (purpose: IntakePurpose) => purposePresets[purpose].label;
export const transientRibbonLabel = (purpose: IntakePurpose) =>
  purpose === 'turn_only' ? '「仅本轮 · 不入记忆」' : purpose === 'ephemeral_24h' ? '「临时便笺 · 用完即焚」' : '';

export function readStoredPurpose(): IntakePurpose {
  const saved = remembered(PURPOSE_STORAGE_KEY);
  return purposeChoices.find(choice => choice === saved) ?? 'save_only';
}

export const rememberPurpose = (purpose: IntakePurpose) => remember(PURPOSE_STORAGE_KEY, purpose);

export type TemporaryIntakeReceipt = { purposePreset: 'ephemeral_24h'; expiresAt: string; shredded: true; text: string };
