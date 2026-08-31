import { AssetMediaController } from 'src/controllers/asset-media.controller';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto';
import { AssetMetadataKey } from 'src/enum';
import { LoggingRepository } from 'src/repositories/logging.repository';
import { AssetMediaService } from 'src/services/asset-media.service';
import { AssetUploadSessionService } from 'src/services/asset-upload-session.service';
import request from 'supertest';
import { factory } from 'test/small.factory';
import { automock, ControllerContext, controllerSetup, mockBaseService } from 'test/utils';

const makeUploadDto = (options?: { omit: string }): Record<string, any> => {
  const dto: Record<string, any> = {
    fileCreatedAt: new Date().toISOString(),
    fileModifiedAt: new Date().toISOString(),
    isFavorite: 'false',
  };

  const omit = options?.omit;
  if (omit) {
    delete dto[omit];
  }

  return dto;
};

describe(AssetMediaController.name, () => {
  let ctx: ControllerContext;
  const assetData = Buffer.from('123');
  const filename = 'example.png';
  const service = mockBaseService(AssetMediaService);
  const uploadSessionService = {
    create: vitest.fn(),
    get: vitest.fn(),
    uploadChunk: vitest.fn(),
    complete: vitest.fn(),
    cancel: vitest.fn(),
    resetAllMocks: vitest.fn(),
  };

  beforeAll(async () => {
    ctx = await controllerSetup(AssetMediaController, [
      { provide: LoggingRepository, useValue: automock(LoggingRepository, { strict: false }) },
      { provide: AssetMediaService, useValue: service },
      { provide: AssetUploadSessionService, useValue: uploadSessionService },
    ]);
    return () => ctx.close();
  });

  beforeEach(() => {
    service.resetAllMocks();
    uploadSessionService.resetAllMocks();
    service.uploadAsset.mockResolvedValue({ status: AssetMediaStatus.DUPLICATE, id: factory.uuid() });

    ctx.reset();
  });

  describe('POST /assets', () => {
    it('should accept metadata', async () => {
      const mobileMetadata = { key: AssetMetadataKey.MobileApp, value: { iCloudId: '123' } };
      const { status } = await request(ctx.getHttpServer())
        .post('/assets')
        .attach('assetData', assetData, filename)
        .field({
          ...makeUploadDto(),
          metadata: JSON.stringify([mobileMetadata]),
        });

      expect(service.uploadAsset).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ metadata: [mobileMetadata] }),
        expect.objectContaining({ originalName: 'example.png' }),
        undefined,
      );

      expect(status).toBe(200);
    });

    it('should handle invalid metadata json', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post('/assets')
        .attach('assetData', assetData, filename)
        .field({
          ...makeUploadDto(),
          metadata: 'not-a-string-string',
        });

      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          { path: ['metadata'], message: 'Invalid input: expected JSON string, received string' },
        ]),
      );
    });

    it('should require `fileCreatedAt`', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post('/assets')
        .attach('assetData', assetData, filename)
        .field({ ...makeUploadDto({ omit: 'fileCreatedAt' }) });
      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          { path: ['fileCreatedAt'], message: 'Invalid input: expected ISO 8601 datetime string, received undefined' },
        ]),
      );
    });

    it('should require `fileModifiedAt`', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post('/assets')
        .attach('assetData', assetData, filename)
        .field(makeUploadDto({ omit: 'fileModifiedAt' }));
      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          { path: ['fileModifiedAt'], message: 'Invalid input: expected ISO 8601 datetime string, received undefined' },
        ]),
      );
    });

    it('should accept a non-UTC timezone offset', async () => {
      const fileCreatedAt = '2026-05-28T19:51:20.555+02:00';
      const { status } = await request(ctx.getHttpServer())
        .post('/assets')
        .attach('assetData', assetData, filename)
        .field({ ...makeUploadDto(), fileCreatedAt });

      expect(status).toBe(200);
      expect(service.uploadAsset).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({
          fileCreatedAt: new Date(fileCreatedAt),
        }),
        expect.objectContaining({ originalName: 'example.png' }),
        undefined,
      );
    });

    it('should reject a timezone-less datetime', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post('/assets')
        .attach('assetData', assetData, filename)
        .field({ ...makeUploadDto(), fileCreatedAt: '2026-05-28T19:51:20.555706' });

      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          { path: ['fileCreatedAt'], message: 'Invalid input: expected ISO 8601 datetime string, received string' },
        ]),
      );
    });

    it('should throw if `isFavorite` is not a boolean', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post('/assets')
        .attach('assetData', assetData, filename)
        .field({ ...makeUploadDto(), isFavorite: 'not-a-boolean' });
      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          { path: ['isFavorite'], message: 'Invalid option: expected one of "true"|"false"' },
        ]),
      );
    });

    it('should throw if `visibility` is not an enum', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post('/assets')
        .attach('assetData', assetData, filename)
        .field({ ...makeUploadDto(), visibility: 'not-an-option' });
      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          { path: ['visibility'], message: expect.stringContaining('Invalid option: expected one of') },
        ]),
      );
    });

    // TODO figure out how to deal with `sendFile`

    // TODO figure out how to deal with `sendFile`
    describe('GET /assets/:id/thumbnail', () => {
      it('should redirect if size=original is requested', async () => {
        const { status } = await request(ctx.getHttpServer()).get(`/assets/${factory.uuid()}/thumbnail?size=original`);
        expect(status).toBe(302);
      });
    });
  });

  describe('POST /assets/upload-sessions', () => {
    it('should create an upload session', async () => {
      const dto = {
        fileCreatedAt: new Date().toISOString(),
        fileModifiedAt: new Date().toISOString(),
        assetData: {
          name: 'photo.jpg',
          size: 1024,
          checksum: 'a'.repeat(40),
          chunkCount: 1,
        },
      };
      uploadSessionService.create.mockResolvedValue({
        id: 'uuid',
        chunkSize: 1024,
        expiresAt: new Date().toISOString(),
        assetData: { acceptedChunkIndexes: [] },
      });

      const { status, body } = await request(ctx.getHttpServer()).post('/assets/upload-sessions').send(dto);

      expect(status).toBe(201);
      expect(uploadSessionService.create).toHaveBeenCalled();
      expect(body.id).toBe('uuid');
    });
  });

  describe('GET /assets/upload-sessions/:id', () => {
    it('should get upload session status', async () => {
      const id = factory.uuid();
      uploadSessionService.get.mockResolvedValue({
        id,
        chunkSize: 1024,
        expiresAt: new Date().toISOString(),
        assetData: { acceptedChunkIndexes: [0] },
      });

      const { status, body } = await request(ctx.getHttpServer()).get(`/assets/upload-sessions/${id}`);

      expect(status).toBe(200);
      expect(uploadSessionService.get).toHaveBeenCalledWith(undefined, id);
      expect(body.id).toBe(id);
      expect(body.assetData.acceptedChunkIndexes).toEqual([0]);
    });
  });

  describe('PUT /assets/upload-sessions/:id/:part/:index', () => {
    it('should upload a chunk', async () => {
      const id = factory.uuid();
      uploadSessionService.uploadChunk.mockResolvedValue({
        id,
        chunkSize: 1024,
        expiresAt: new Date().toISOString(),
        assetData: { acceptedChunkIndexes: [0] },
      });

      const { status, body } = await request(ctx.getHttpServer())
        .put(`/assets/upload-sessions/${id}/assetData/0`)
        .set('Content-Type', 'application/octet-stream')
        .send(Buffer.from('chunk-data'));

      expect(status).toBe(200);
      expect(uploadSessionService.uploadChunk).toHaveBeenCalledWith(undefined, id, 'assetData', 0, expect.anything());
      expect(body.assetData.acceptedChunkIndexes).toEqual([0]);
    });
  });

  describe('DELETE /assets/upload-sessions/:id', () => {
    it('should cancel an upload session', async () => {
      const id = factory.uuid();

      const { status } = await request(ctx.getHttpServer()).delete(`/assets/upload-sessions/${id}`);

      expect(status).toBe(204);
      expect(uploadSessionService.cancel).toHaveBeenCalledWith(undefined, id);
    });
  });

  describe('POST /assets/upload-sessions/:id/complete', () => {
    it('should complete an upload session', async () => {
      const id = factory.uuid();
      const response = { id: factory.uuid(), status: AssetMediaStatus.CREATED };
      uploadSessionService.complete.mockResolvedValue(response);

      const { status, body } = await request(ctx.getHttpServer()).post(`/assets/upload-sessions/${id}/complete`);

      expect(status).toBe(201);
      expect(uploadSessionService.complete).toHaveBeenCalledWith(undefined, id);
      expect(body).toEqual(response);
    });

    it('should preserve the duplicate response status', async () => {
      const id = factory.uuid();
      const response = { id: factory.uuid(), status: AssetMediaStatus.DUPLICATE };
      uploadSessionService.complete.mockResolvedValue(response);

      const { status } = await request(ctx.getHttpServer()).post(`/assets/upload-sessions/${id}/complete`);

      expect(status).toBe(200);
    });
  });
});
