import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import mockfs from 'mock-fs';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { StorageCore } from 'src/cores/storage.core';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto';
import { AssetUploadSessionCreateDto, UploadFieldName } from 'src/dtos/asset-media.dto';
import { StorageFolder } from 'src/enum';
import { LoggingRepository } from 'src/repositories/logging.repository';
import { StorageRepository } from 'src/repositories/storage.repository';
import { AssetMediaService } from 'src/services/asset-media.service';
import { AssetUploadSessionService } from 'src/services/asset-upload-session.service';
import { authStub } from 'test/fixtures/auth.stub';

const checksum = (data: string) => createHash('sha1').update(data).digest('hex');

const createDto = (asset = 'abc', sidecar?: string): AssetUploadSessionCreateDto =>
  ({
    fileCreatedAt: new Date('2026-01-01T00:00:00.000Z'),
    fileModifiedAt: new Date('2026-01-01T00:00:00.000Z'),
    filename: 'photo.jpg',
    assetData: {
      name: 'photo.jpg',
      size: asset.length,
      checksum: checksum(asset),
      chunkCount: 1,
    },
    ...(sidecar && {
      sidecarData: {
        name: 'photo.xmp',
        size: sidecar.length,
        checksum: checksum(sidecar),
        chunkCount: 1,
      },
    }),
  }) as AssetUploadSessionCreateDto;

describe('AssetUploadSessionService', () => {
  let service: AssetUploadSessionService;
  let uploadAsset: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockfs({ '/data': {} });
    StorageCore.reset();
    StorageCore.setMediaLocation('/data');
    const logger = LoggingRepository.create();
    uploadAsset = vi.fn((_auth: any, _dto: any, file: any) => ({
      id: file.uuid,
      status: AssetMediaStatus.CREATED,
    }));
    const assetMediaService = {
      getUploadFolder: ({ auth, file }: any) =>
        StorageCore.getNestedFolder(StorageFolder.Upload, auth.user.id, file.uuid),
      getUploadFilename: ({ fieldName, file }: any) =>
        `${file.uuid}${fieldName === UploadFieldName.SIDECAR_DATA ? '.xmp' : '.jpg'}`,
      uploadAsset,
    } as unknown as AssetMediaService;
    service = new AssetUploadSessionService(new StorageRepository(logger), logger, assetMediaService);
  });

  afterEach(() => {
    mockfs.restore();
    StorageCore.reset();
  });

  it('creates a session and reports accepted chunks', async () => {
    const created = await service.create(authStub.user1, createDto());

    expect(created).toMatchObject({
      chunkSize: 10 * 1024 * 1024,
      assetData: expect.objectContaining({ acceptedChunkIndexes: [] }),
    });

    const status = await service.get(authStub.user1, created.id);
    expect(status.assetData.acceptedChunkIndexes).toEqual([]);
  });

  it('stores chunks atomically and accepts identical retries', async () => {
    const { id } = await service.create(authStub.user1, createDto());

    await service.uploadChunk(authStub.user1, id, UploadFieldName.ASSET_DATA, 0, Readable.from(Buffer.from('abc')));
    await expect(
      service.uploadChunk(authStub.user1, id, UploadFieldName.ASSET_DATA, 0, Readable.from(Buffer.from('abc'))),
    ).resolves.toMatchObject({ assetData: { acceptedChunkIndexes: [0] } });

    await expect(
      service.uploadChunk(authStub.user1, id, UploadFieldName.ASSET_DATA, 0, Readable.from(Buffer.from('xyz'))),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects invalid chunk lengths and indexes without accepting them', async () => {
    const { id } = await service.create(authStub.user1, createDto());

    await expect(
      service.uploadChunk(authStub.user1, id, UploadFieldName.ASSET_DATA, 0, Readable.from(Buffer.from('ab'))),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.uploadChunk(authStub.user1, id, UploadFieldName.ASSET_DATA, 1, Readable.from(Buffer.from('abc'))),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.get(authStub.user1, id)).resolves.toMatchObject({
      assetData: { acceptedChunkIndexes: [] },
    });
  });

  it('isolates sessions by owner and removes them on cancellation', async () => {
    const { id } = await service.create(authStub.user1, createDto());

    await expect(service.get(authStub.admin, id)).rejects.toBeInstanceOf(NotFoundException);
    await service.cancel(authStub.user1, id);
    await expect(service.get(authStub.user1, id)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('assembles the primary file and delegates it to asset ingestion', async () => {
    const { id } = await service.create(authStub.user1, createDto('abc'));
    await service.uploadChunk(authStub.user1, id, UploadFieldName.ASSET_DATA, 0, Readable.from(Buffer.from('abc')));

    const response = await service.complete(authStub.user1, id);

    expect(response).toMatchObject({ status: AssetMediaStatus.CREATED });
    expect(uploadAsset).toHaveBeenCalledOnce();
    expect(uploadAsset).toHaveBeenCalledWith(
      authStub.user1,
      expect.objectContaining({ filename: 'photo.jpg' }),
      expect.objectContaining({ originalName: 'photo.jpg', size: 3, checksum: Buffer.from(checksum('abc'), 'hex') }),
      undefined,
    );
  });

  it('assembles and delegates an optional sidecar file', async () => {
    const { id } = await service.create(authStub.user1, createDto('abc', '<xmp/>'));
    await service.uploadChunk(authStub.user1, id, UploadFieldName.ASSET_DATA, 0, Readable.from(Buffer.from('abc')));
    await service.uploadChunk(
      authStub.user1,
      id,
      UploadFieldName.SIDECAR_DATA,
      0,
      Readable.from(Buffer.from('<xmp/>')),
    );

    await service.complete(authStub.user1, id);

    expect(uploadAsset).toHaveBeenCalledWith(
      authStub.user1,
      expect.anything(),
      expect.objectContaining({ originalName: 'photo.jpg' }),
      expect.objectContaining({ originalName: 'photo.xmp', size: 6, checksum: Buffer.from(checksum('<xmp/>'), 'hex') }),
    );
  });

  it('persists the response and returns it for repeated completion and status requests', async () => {
    const { id } = await service.create(authStub.user1, createDto());
    await service.uploadChunk(authStub.user1, id, UploadFieldName.ASSET_DATA, 0, Readable.from(Buffer.from('abc')));

    const first = await service.complete(authStub.user1, id);
    const second = await service.complete(authStub.user1, id);
    const status = await service.get(authStub.user1, id);

    expect(second).toEqual(first);
    expect(status.completed).toEqual(first);
    expect(uploadAsset).toHaveBeenCalledOnce();
    expect(status.assetData.acceptedChunkIndexes).toEqual([]);
  });

  it('keeps chunks resumable when ingestion fails', async () => {
    uploadAsset.mockRejectedValueOnce(new Error('ingestion failed'));
    const { id } = await service.create(authStub.user1, createDto());
    await service.uploadChunk(authStub.user1, id, UploadFieldName.ASSET_DATA, 0, Readable.from(Buffer.from('abc')));

    await expect(service.complete(authStub.user1, id)).rejects.toThrow('ingestion failed');
    await expect(service.get(authStub.user1, id)).resolves.toMatchObject({
      assetData: { acceptedChunkIndexes: [0] },
    });

    await expect(service.complete(authStub.user1, id)).resolves.toMatchObject({ status: AssetMediaStatus.CREATED });
    expect(uploadAsset).toHaveBeenCalledTimes(2);
  });

  it('rejects a corrupt file without ingesting an asset or retaining the session', async () => {
    const { id } = await service.create(authStub.user1, createDto('xyz'));
    await service.uploadChunk(authStub.user1, id, UploadFieldName.ASSET_DATA, 0, Readable.from(Buffer.from('abc')));

    await expect(service.complete(authStub.user1, id)).rejects.toBeInstanceOf(BadRequestException);
    expect(uploadAsset).not.toHaveBeenCalled();
    await expect(service.get(authStub.user1, id)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('retains incomplete sessions and removes expired sessions', async () => {
    const { id } = await service.create(authStub.user1, createDto());

    await expect(service.complete(authStub.user1, id)).rejects.toBeInstanceOf(ConflictException);
    expect(await service.removeExpiredSessions(Date.now() + 2 * 24 * 60 * 60 * 1000)).toBe(1);
    await expect(service.get(authStub.user1, id)).rejects.toBeInstanceOf(NotFoundException);
  });
});
