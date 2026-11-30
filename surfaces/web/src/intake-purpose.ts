import { remember, remembered } from './api';
import type { IntakeMetadata } from './intake';

const PURPOSE_STORAGE_KEY = 'today-v2:intake-default-purpose';
export type IntakePurpose = NonNullable<IntakeMetadata['purposePreset']> | 'ephemeral_24h';
export const purposePresets = {
  save_only: { label: '仅保存', privacy: '原件仅本人可回看，不进入识别、教学或后台研究。' },
  learning: { label: '学习使用', privacy: '允许识别、教学、索引及获准的研究。' },
  turn_only: { label: '仅本轮使用', privacy: '本次仅在本机识别。原件供本人回看，隔离于后续对话、模型检索、记忆与后台研究。' },
  ephemeral_24h: { label: '不留存临时 24h', privacy: '仅本机识别，完成、取消或最晚 24 小时销毁加密原件。' },
} satisfies Record<IntakePurpose, {label: string; privacy: string}>;
export const purposeChoices = Object.keys(purposePresets) as IntakePurpose[];

export function readStoredPurpose(): IntakePurpose {
  const saved = remembered(PURPOSE_STORAGE_KEY);
  return purposeChoices.find(choice => choice === saved) ?? 'save_only';
}

export const rememberPurpose = (purpose: IntakePurpose) => remember(PURPOSE_STORAGE_KEY, purpose);

export type TemporaryIntakeReceipt = { purposePreset: 'ephemeral_24h'; expiresAt: string; shredded: true; text: string };
