import type { IntakeMetadata } from './intake';
import type { IntakePurpose, TemporaryIntakeReceipt } from './intake-purpose';
import { requestId, submissionId } from "./api";
import { bindDeletionWatermark, synchronizeDeletion, verifyGenerationReceipt } from "./deletion-watermark";

const structuredIntakePattern = /\.(?:pdf|png|jpe?g|webp|heic|heif|avif|tiff?)$/i;

export const materialFetchHelpers = {
  requestId,
  async submitIntake(file: File, title: string, purpose: IntakePurpose, signal: AbortSignal) {
    await synchronizeDeletion();
    const id = submissionId();
    const watermark = bindDeletionWatermark(id);
    const structured = file.type.startsWith("image/") || file.type === "application/pdf" || structuredIntakePattern.test(file.name);
    const form = new FormData();
    form.set("extraction", purpose === "learning" && structured ? "vision_llm" : "local");
    form.set("purposePreset", purpose);
    form.set("requestId", id);
    form.set("title", title);
    form.set("file", file);
    form.set("deletionWatermark", watermark);
    const response = await fetch("/api/intake", { method: "POST", body: form, signal });
    verifyGenerationReceipt(response, watermark);
    if (!response.ok) throw new Error("文件交入尚未确认，请重试。");
    const value = await response.json() as IntakeMetadata | TemporaryIntakeReceipt;
    if (value.purposePreset === 'ephemeral_24h') {
      if (!value.shredded) throw new Error('临时销毁尚未确认。');
      return value;
    }
    if (!value.id) throw new Error("服务端没有返回材料编号。");
    return value;
  },
};
