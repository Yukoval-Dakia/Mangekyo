import { createCommandReadContext, factId, isFactUnavailable, type Db } from '../../../kernel/src/host-api.ts';
import { blindDropAlignmentTemplatePdf } from '../../../modules/capture/blind-drop-alignment.ts';
import { buildHeaderIntakeInput, parseMultipartIntakeForm, requireHeaderRequestId } from '../../../modules/capture/intake-operations.ts';
import { intakeFactType, intakeFileLimit, materialType } from '../../../modules/capture/views/intake-document.ts';
import { RequestError, sendJson, submittedWatermark, type StudioRouteKit } from '../core/endpoint-kit.ts';
import { intakeIdFor, studioHost } from '../core/identity.ts';
import { captureBlindDrop, readBody, type openIntake } from '../core/intake.ts';
import { readIntakeDiagramPng } from './question-image.ts';

export function registerBlindDropRoutes(kit: StudioRouteKit, intake: Pick<ReturnType<typeof openIntake>, 'capture'>, db: Db) {
  kit.raw('POST', '/api/papers/blind-drop', async (req, res) => {
    const rawType = req.headers['content-type'] ?? '';
    const mediaType = rawType.split(';', 1)[0]?.toLowerCase() ?? '';
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    let bytes: Buffer;
    let upload;
    if (mediaType === 'multipart/form-data') {
      const body = await readBody(req, intakeFileLimit + 512 * 1024);
      const form = await new Response(new Uint8Array(body), { headers: { 'Content-Type': rawType } }).formData().catch(() => {
        throw new RequestError(400, '文件表单无法读取。');
      });
      const parsed = parseMultipartIntakeForm(form, false, submittedWatermark, { allowMultiple: false });
      if (parsed.kind !== 'capture') throw new RequestError(400, '盲投每次接收一份 PDF 或照片。');
      bytes = Buffer.from(await parsed.file.arrayBuffer());
      upload = parsed;
    } else {
      upload = buildHeaderIntakeInput(req.headers, requireHeaderRequestId(req.headers), mediaType, submittedWatermark);
      bytes = await readBody(req, intakeFileLimit);
    }
    const result = await captureBlindDrop(intake, { ...upload.fields, bytes, signal: controller.signal });
    if (controller.signal.aborted) return;
    res.setHeader('X-Deletion-Watermark', upload.watermark);
    sendJson(res, 'extraction' in result && result.extraction.status === 'pending' ? 202 : 201, result);
  });

  kit.raw('GET', '/api/papers/blind-drop/template', async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="scratch-a4.pdf"', 'X-Content-Type-Options': 'nosniff' }).end(blindDropAlignmentTemplatePdf());
  });

  kit.raw('GET', '/api/papers/blind-drop/:ulid/diagram/:item', async (_req, res, [materialId, draftId]) => {
    if (!materialId || !draftId) throw new RequestError(404, '找不到图式裁切。');
    const host = studioHost(db);
    const found = await host.lockedTx(async tx => {
      const read = createCommandReadContext(tx, 'storage');
      const [id, options] = [factId(materialId), { mode: 'following', requirePurpose: 'teaching' } as const];
      const [material, document] = await Promise.all([read.fact(id, options), read.fact(intakeIdFor(id), options)]);
      const image = material.type === materialType && document.type === intakeFactType ? await readIntakeDiagramPng(host.boundDb(tx), document, draftId) : undefined;
      if (!image) return false;
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).end(image);
      return true;
    }).catch(error => (isFactUnavailable(error) || error instanceof RequestError ? false : Promise.reject(error)));
    if (!found) throw new RequestError(404, '图式裁切已更新或原件不可用。');
  });
}
