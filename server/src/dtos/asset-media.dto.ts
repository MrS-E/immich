import { createZodDto } from 'nestjs-zod';
import { HistoryBuilder } from 'src/decorators';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto';
import { AssetMetadataUpsertItemSchema } from 'src/dtos/asset.dto';
import { ApiCustomExtension, AssetVisibilitySchema } from 'src/enum';
import { isoDatetimeToDate, JsonParsed, stringToBool } from 'src/validation';
import z from 'zod';

export enum AssetMediaSize {
  Original = 'original',
  /**
   * An full-sized image extracted/converted from non-web-friendly formats like RAW/HIF.
   * or otherwise the original image itself.
   */
  FULLSIZE = 'fullsize',
  PREVIEW = 'preview',
  THUMBNAIL = 'thumbnail',
}

const AssetMediaSizeSchema = z.enum(AssetMediaSize).describe('Asset media size').meta({ id: 'AssetMediaSize' });

const AssetMediaOptionsSchema = z
  .object({
    size: AssetMediaSizeSchema.optional().meta(
      new HistoryBuilder()
        .updated('v3', "Specifying 'original' is deprecated. Use the original endpoint directly instead")
        .getExtensions(),
    ),
    edited: stringToBool.default(false).optional().describe('Return edited asset if available'),
  })
  .meta({ id: 'AssetMediaOptionsDto' });

export enum UploadFieldName {
  ASSET_DATA = 'assetData',
  SIDECAR_DATA = 'sidecarData',
  PROFILE_DATA = 'file',
}

const AssetMediaBaseSchema = z.object({
  fileCreatedAt: isoDatetimeToDate.describe('File creation date'),
  fileModifiedAt: isoDatetimeToDate.describe('File modification date'),
  duration: z.coerce.number().int().min(0).optional().describe('Duration in milliseconds (for videos)'),
  filename: z.string().optional().describe('Filename'),
  /**
   * The properties below are added to correctly generate the API docs and client SDKs. Validation should be handled
   * in the controller. File parts never reach the request body, so they must be optional here
   */
  [UploadFieldName.ASSET_DATA]: z
    .any()
    .optional()
    .describe('Asset file data')
    .meta({ type: 'string', format: 'binary', [ApiCustomExtension.Required]: true }),
});

const AssetMediaCreateSchema = AssetMediaBaseSchema.extend({
  isFavorite: stringToBool.optional().describe('Mark as favorite'),
  visibility: AssetVisibilitySchema.optional(),
  livePhotoVideoId: z.uuidv4().optional().describe('Live photo video ID'),
  metadata: JsonParsed.pipe(z.array(AssetMetadataUpsertItemSchema)).optional().describe('Asset metadata items'),
  [UploadFieldName.SIDECAR_DATA]: z
    .any()
    .optional()
    .describe('Sidecar file data')
    .meta({ type: 'string', format: 'binary' }),
}).meta({ id: 'AssetMediaCreateDto' });

const checksumSchema = z
  .string()
  .refine(
    (checksum) => /^[a-f\d]{40}$/i.test(checksum) || /^[A-Za-z\d+/]{27}=$/.test(checksum),
    'Checksum must be a SHA-1 hash encoded as hexadecimal or base64',
  )
  .describe('SHA-1 checksum (hexadecimal or base64)');

const AssetUploadSessionFileSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^/\\\0]+$/, 'Filename must not contain path separators')
      .describe('Original filename'),
    size: z.number().int().positive().safe().describe('File size in bytes'),
    checksum: checksumSchema,
    chunkCount: z.number().int().positive().describe('Number of chunks in the file'),
  })
  .meta({ id: 'AssetUploadSessionFileDto' });

const AssetUploadSessionCreateSchema = AssetMediaCreateSchema.omit({
  [UploadFieldName.ASSET_DATA]: true,
  [UploadFieldName.SIDECAR_DATA]: true,
})
  .extend({
    [UploadFieldName.ASSET_DATA]: AssetUploadSessionFileSchema,
    [UploadFieldName.SIDECAR_DATA]: AssetUploadSessionFileSchema.optional(),
  })
  .meta({ id: 'AssetUploadSessionCreateDto' });

const AssetUploadSessionFileStatusSchema = AssetUploadSessionFileSchema.extend({
  acceptedChunkIndexes: z.array(z.number().int().nonnegative()).describe('Indexes of accepted chunks'),
}).meta({ id: 'AssetUploadSessionFileStatusDto' });

const AssetUploadSessionResponseSchema = z
  .object({
    id: z.uuidv4().describe('Upload session ID'),
    chunkSize: z.number().int().positive().describe('Chunk size in bytes'),
    expiresAt: z.iso.datetime().describe('Session expiration date'),
    assetData: AssetUploadSessionFileStatusSchema,
    completed: z
      .object({
        id: z.uuidv4().describe('Asset media ID'),
        status: z.enum(AssetMediaStatus).describe('Upload status'),
      })
      .optional()
      .describe('The completed asset response, when the session has already been completed'),
    sidecarData: AssetUploadSessionFileStatusSchema.optional(),
  })
  .meta({ id: 'AssetUploadSessionResponseDto' });

const AssetUploadSessionChunkParamsSchema = z
  .object({
    id: z.uuidv4().describe('Upload session ID'),
    part: z.enum([UploadFieldName.ASSET_DATA, UploadFieldName.SIDECAR_DATA]).describe('File part'),
    index: z.coerce.number().int().nonnegative().safe().describe('Zero-based chunk index'),
  })
  .meta({ id: 'AssetUploadSessionChunkParamsDto' });

const AssetBulkUploadCheckItemSchema = z
  .object({
    id: z.string().describe('Client-side identifier echoed in the response to match results to inputs (e.g. filename)'),
    checksum: z.string().describe('Base64 or hex encoded SHA1 hash'),
  })
  .meta({ id: 'AssetBulkUploadCheckItem' });

const AssetBulkUploadCheckSchema = z
  .object({
    assets: z.array(AssetBulkUploadCheckItemSchema).describe('Assets to check'),
  })
  .meta({ id: 'AssetBulkUploadCheckDto' });

export class AssetMediaOptionsDto extends createZodDto(AssetMediaOptionsSchema) {}
export class AssetMediaCreateDto extends createZodDto(AssetMediaCreateSchema) {}
export class AssetBulkUploadCheckDto extends createZodDto(AssetBulkUploadCheckSchema) {}
export class AssetUploadSessionFileDto extends createZodDto(AssetUploadSessionFileSchema) {}
export class AssetUploadSessionCreateDto extends createZodDto(AssetUploadSessionCreateSchema) {}
export class AssetUploadSessionFileStatusDto extends createZodDto(AssetUploadSessionFileStatusSchema) {}
export class AssetUploadSessionResponseDto extends createZodDto(AssetUploadSessionResponseSchema) {}
export class AssetUploadSessionChunkParamsDto extends createZodDto(AssetUploadSessionChunkParamsSchema) {}
