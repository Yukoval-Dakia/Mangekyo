import { blindDropAlignmentTemplatePdf } from '../../modules/capture/blind-drop-alignment.ts';
import { buildHeaderIntakeInput, parseMultipartIntakeForm, requireHeaderRequestId } from '../../modules/capture/intake-operations.ts';
import { intakeFileLimit } from '../../modules/capture/intake-values.ts';
import { RequestError, submittedWatermark, sendJson, type StudioRouteKit } from '../host-core/endpoint-kit.ts';
import { captureBlindDrop, readBody, type openIntake } from '../host-core/intake.ts';
import { createCommandReadContext, factId, isFactUnavailable, type Db } from '../../kernel/src/host-api.ts';
import { intakeFactType, materialType } from '../../modules/capture/intake-values.ts';
import { intakeIdFor, studioHost } from '../host-core/identity.ts';
import { readIntakeDiagramPng } from './question-image.ts';

type BlindDropIntake = Pick<ReturnType<typeof openIntake>, 'capture'>;

export function registerBlindDropRoutes(kit: StudioRouteKit, intake: BlindDropIntake, db: Db) {
  kit.raw('POST', '/api/papers/blind-drop', async (req, res) => {
    const rawType = req.headers['content-type'] ?? '';
    const mediaType = rawType.split(';', 1)[0]?.toLowerCase() ?? '';
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    let bytes: Buffer;
    let upload;
    if (mediaType === 'multipart/form-data') {
      const body = await readBody(req, intakeFileLimit + 512 * 1024);
      const form = await new Response(new Uint8Array(body), { headers: { 'Content-Type': rawType } }).formData()
        .catch(() => { throw new RequestError(400, '文件表单无法读取。'); });
      const parsed = parseMultipartIntakeForm(form, false, submittedWatermark, { allowMultiple: false });
      if (parsed.kind !== 'capture') throw new RequestError(400, '盲投每次接收一份 PDF 或照片。');
      bytes = Buffer.from(await parsed.file.arrayBuffer());
      upload = parsed;
    } else {
      upload = buildHeaderIntakeInput(req.headers, requireHeaderRequestId(req.headers), mediaType, submittedWatermark);
      bytes = await readBody(req, intakeFileLimit);
    }
    const { fields, watermark } = upload;
    const result = await captureBlindDrop(intake, { ...fields, bytes, signal: controller.signal });
    if (controller.signal.aborted) return;
    res.setHeader('X-Deletion-Watermark', watermark);
    sendJson(res, 'extraction' in result && result.extraction.status === 'pending' ? 202 : 201, result);
  });

  kit.raw('GET', '/api/papers/blind-drop/template', async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="scratch-a4.pdf"',
      'X-Content-Type-Options': 'nosniff' }).end(blindDropAlignmentTemplatePdf());
  });

  kit.raw('GET', '/api/papers/blind-drop/:ulid/diagram/:item', async (_req, res, [materialId, draftId]) => {
    if (!materialId || !draftId) throw new RequestError(404, '找不到图式裁切。');
    const host = studioHost(db);
    const found = await host.lockedTx(async tx => {
      const read = createCommandReadContext(tx, 'storage');
      const id = factId(materialId), options = { mode: 'following', requirePurpose: 'teaching' } as const;
      const material = await read.fact(id, options);
      const document = await read.fact(intakeIdFor(id), options);
      if (material.type !== materialType || document.type !== intakeFactType) return false;
      const image = await readIntakeDiagramPng(host.boundDb(tx), document, draftId);
      if (!image) return false;
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff' }).end(image);
      return true;
    }).catch(error => {
      if (isFactUnavailable(error) || error instanceof RequestError) return false;
      throw error;
    });
    if (!found) throw new RequestError(404, '图式裁切已更新或原件不可用。');
  });
}
