import { defineFact } from '@mangekyo/kernel';
import { assetType, parseAsset } from '../views/asset-contract.ts';

export default defineFact({ type: assetType, schema: { parse: parseAsset } });
