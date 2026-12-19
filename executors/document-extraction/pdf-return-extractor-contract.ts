import type { PixelBox } from './paper-extraction.ts';

export class PdfReturnError extends Error {}

export type PaperRaster = {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
};
export type MarkedRaster = PaperRaster & { readonly redMask: Uint8Array };
export type Anchor = {
  readonly issuanceId: string;
  readonly attemptId: string;
  readonly page: number;
  readonly paperRev: number;
  readonly layoutHash: string;
};
export type Slot = {
  readonly itemId: string;
  readonly slotId: string;
  readonly number: string;
  readonly index: number;
  readonly page: number;
  readonly bbox: PixelBox;
} & ({ readonly slotKind: 'answer' } | {
  readonly slotKind: 'diagram_overlay';
  readonly diagram: {
    readonly lines: readonly (readonly [number, number, number, number])[];
    readonly labels: readonly { readonly x: number; readonly y: number; readonly text: string }[];
  };
});
export type Sheet = {
  readonly page: number;
  readonly width: number;
  readonly height: number;
  readonly slots: readonly Slot[];
  readonly text: readonly { readonly x: number; readonly y: number; readonly size: number; readonly text: string; readonly width?: number }[];
};
export type Layout = Pick<Anchor, 'issuanceId' | 'paperRev' | 'layoutHash'> & { readonly pages: readonly Sheet[] };
export type LocateMark = { readonly x: number; readonly y: number; readonly size: number; readonly text: string };
export type PrintMarkers<T extends Layout> = (manifest: T, attemptId: string, sheet: Sheet) => readonly LocateMark[];
export type SlotPixels = {
  readonly width: number;
  readonly height: number;
  readonly black: Uint8Array;
  readonly red: Uint8Array;
  readonly composite?: Uint8Array | undefined;
  readonly blackPixels: number;
  readonly redPixels: number;
};
export type PdfReturnProtocol = {
  readonly decode: (text: string) => { readonly anchor: Anchor; readonly corner: number };
  readonly marks: PrintMarkers<Layout>;
  readonly subtract: (input: { readonly clean: PaperRaster; readonly returned: MarkedRaster;
    readonly bbox: PixelBox; readonly slotKind: Slot['slotKind']; readonly photo: boolean }) => SlotPixels;
  readonly pixels: (slot: Slot, sheet: Sheet, raster: PaperRaster) => PixelBox;
};
