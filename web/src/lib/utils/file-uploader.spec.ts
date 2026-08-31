import {
  AssetMediaStatus,
  AssetUploadAction,
  type AssetMediaResponseDto,
  type AssetUploadSessionFileStatusDto,
  type UserAdminResponseDto,
} from '@immich/sdk';
import { get } from 'svelte/store';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { uploadManager } from '$lib/managers/upload-manager.svelte';
import { uploadAssetsStore } from '$lib/stores/upload';
import { UploadState } from '$lib/types';
import * as utils from '$lib/utils';
import { AbortError, cancelUploadRequests } from '$lib/utils';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import {
  ASSET_UPLOAD_SESSION_THRESHOLD,
  RESUMABLE_UPLOAD_STORAGE_KEY,
  fileUploader,
  fileUploadHandler,
} from './file-uploader';

const assetChecksum = 'a'.repeat(40);
const sidecarChecksum = 'b'.repeat(40);

class HashWorker {
  #messageListener?: (event: MessageEvent<{ result: string }>) => void;

  addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    if (type === 'message') {
      this.#messageListener = listener as (event: MessageEvent<{ result: string }>) => void;
    }
  }

  postMessage(file: File) {
    this.#messageListener?.({
      data: { result: file.name.endsWith('.xmp') ? sidecarChecksum : assetChecksum },
    } as MessageEvent<{ result: string }>);
  }

  terminate() {}
}

const createLargeFile = (name = 'large.jpg') =>
  new File([new Uint8Array(ASSET_UPLOAD_SESSION_THRESHOLD + 1)], name, { type: 'image/jpeg' });

const createSessionFile = (
  file: File,
  checksum: string,
  acceptedChunkIndexes: number[] = [],
): AssetUploadSessionFileStatusDto => ({
  name: file.name,
  size: file.size,
  checksum,
  chunkCount: Math.ceil(file.size / ASSET_UPLOAD_SESSION_THRESHOLD),
  acceptedChunkIndexes,
});

const createSession = (assetFile: File, sidecarFile?: File, acceptedAssetChunks: number[] = []) => ({
  id: 'session-id',
  chunkSize: ASSET_UPLOAD_SESSION_THRESHOLD,
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  assetData: createSessionFile(assetFile, assetChecksum, acceptedAssetChunks),
  ...(sidecarFile && { sidecarData: createSessionFile(sidecarFile, sidecarChecksum) }),
});

const setAuthenticatedUser = () => {
  authManager.setUser({ id: 'user-123', email: 'test@example.com' } as UserAdminResponseDto);
  authManager.setPreferences(preferencesFactory.build());
};

const mockAcceptedBulkCheck = () => {
  sdkMock.checkBulkUpload.mockResolvedValue({
    results: [{ id: 'large.jpg', action: AssetUploadAction.Accept }],
  });
};

describe('fileUploader error handling', () => {
  const mockFile = new File(['content'], 'test.jpg', { type: 'image/jpeg' });
  const mockUserObject = { id: 'user-123', email: 'test@example.com' } as UserAdminResponseDto;
  const mockError = new Error('Upload failed');
  const mockUploadResponse = { id: 'mock-id', status: AssetMediaStatus.Created } as AssetMediaResponseDto;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('Worker', HashWorker);
    vi.spyOn(uploadManager, 'getExtensions').mockReturnValue(['.jpg']);
    uploadAssetsStore.reset();
    authManager.reset();
    localStorage.clear();
    sdkMock.checkBulkUpload.mockReset();
    sdkMock.createUploadSession.mockReset();
    sdkMock.getUploadSession.mockReset();
    sdkMock.completeUploadSession.mockReset();
    sdkMock.cancelUploadSession.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  for (const [name, mockUser] of [
    ['logged-in users', true],
    ['anonymous users', false],
  ] as const) {
    describe(`for ${name}`, () => {
      beforeEach(() => {
        if (mockUser) {
          authManager.setUser(mockUserObject);
        }
      });

      it(`should transition successful uploads to done`, async () => {
        vi.spyOn(utils, 'uploadRequest').mockResolvedValue({ status: 200, data: mockUploadResponse });

        await fileUploadHandler({ files: [mockFile] });

        const items = get(uploadAssetsStore);
        expect(items.length).toBe(1);
        expect(items[0].state).toBe(UploadState.DONE);
      });

      it('should capture errors', async () => {
        vi.spyOn(utils, 'uploadRequest').mockRejectedValue(mockError);

        await fileUploadHandler({ files: [mockFile] });

        const items = get(uploadAssetsStore);
        expect(items.length).toBe(1);
        expect(items[0].state).toBe(UploadState.ERROR);
      });
    });
  }

  it('should suppress errors on logout', async () => {
    authManager.setUser(mockUserObject);
    authManager.setPreferences(preferencesFactory.build());
    vi.spyOn(utils, 'uploadRequest').mockImplementationOnce(() => {
      authManager.reset();
      return Promise.reject(mockError);
    });

    await fileUploadHandler({ files: [mockFile] });

    const items = get(uploadAssetsStore);
    expect(items.length).toBe(1);
    expect(items[0].state).toBe(UploadState.STARTED);
  });

  describe('resumable uploads', () => {
    it('uses the legacy multipart request below the resumable threshold', async () => {
      const file = new File(['small'], 'small.jpg', { type: 'image/jpeg' });
      const upload = vi.spyOn(utils, 'uploadRequest').mockResolvedValue({ status: 201, data: mockUploadResponse });

      await fileUploader({ assetFile: file, deviceAssetId: 'small-upload' });

      expect(upload).toHaveBeenCalledOnce();
      expect(sdkMock.createUploadSession).not.toHaveBeenCalled();
    });

    it('initializes a session, uploads sidecar chunks, propagates headers, and reports aggregate progress', async () => {
      setAuthenticatedUser();
      mockAcceptedBulkCheck();
      const assetFile = createLargeFile();
      const sidecarFile = new File(['sidecar'], 'large.xmp', { type: 'application/xml' });
      const session = createSession(assetFile, sidecarFile);
      const response = { id: 'asset-id', status: AssetMediaStatus.Created } as AssetMediaResponseDto;
      sdkMock.createUploadSession.mockResolvedValue(session);
      sdkMock.completeUploadSession.mockResolvedValue(response);
      const binaryUpload = vi.spyOn(utils, 'uploadBinaryRequest').mockImplementation((options) => {
        options.onUploadProgress?.({ loaded: options.data.size, total: options.data.size } as ProgressEvent<XMLHttpRequestEventTarget>);
        return Promise.resolve({ status: 200, data: session });
      });
      const progress = vi.spyOn(uploadAssetsStore, 'updateProgress');
      vi.spyOn(authManager, 'params', 'get').mockReturnValue({ key: 'share-key', slug: 'share-slug' });

      await fileUploader({
        assetFile,
        sidecarFile,
        deviceAssetId: 'large-upload',
        extraHeaders: { 'x-custom-header': 'custom-value' },
      });

      expect(sdkMock.createUploadSession).toHaveBeenCalledWith(
        expect.objectContaining({
          key: 'share-key',
          slug: 'share-slug',
          assetUploadSessionCreateDto: expect.objectContaining({
            assetData: expect.objectContaining({ name: assetFile.name, checksum: assetChecksum }),
            sidecarData: expect.objectContaining({ name: sidecarFile.name, checksum: sidecarChecksum }),
          }),
        }),
        expect.objectContaining({
          headers: {
            'x-immich-share-key': 'share-key',
            'x-immich-share-slug': 'share-slug',
            'x-custom-header': 'custom-value',
          },
        }),
      );
      expect(binaryUpload).toHaveBeenCalledTimes(3);
      expect(binaryUpload.mock.calls.every(([options]) => options.headers?.['x-custom-header'] === 'custom-value')).toBe(
        true,
      );
      expect(binaryUpload.mock.calls.every(([options]) => options.headers?.['x-immich-share-key'] === 'share-key')).toBe(
        true,
      );
      const loaded = progress.mock.calls.map(([id, bytes]) => (id === 'large-upload' ? bytes : 0));
      expect(loaded).toEqual([...loaded].sort((left, right) => left - right));
      expect(loaded.at(-1)).toBe(assetFile.size + sidecarFile.size);
      expect(sdkMock.completeUploadSession).toHaveBeenCalledWith(
        { id: 'session-id', key: 'share-key', slug: 'share-slug' },
        expect.objectContaining({ headers: expect.objectContaining({ 'x-custom-header': 'custom-value' }) }),
      );
    });

    it('resumes from the server status and only uploads missing chunks', async () => {
      setAuthenticatedUser();
      mockAcceptedBulkCheck();
      const assetFile = createLargeFile();
      const session = createSession(assetFile, undefined, [0]);
      const response = { id: 'asset-id', status: AssetMediaStatus.Created } as AssetMediaResponseDto;
      localStorage.setItem(
        RESUMABLE_UPLOAD_STORAGE_KEY,
        JSON.stringify([
          {
            sessionId: session.id,
            scope: 'user:user-123',
            expiresAt: session.expiresAt,
            assetData: {
              name: assetFile.name,
              size: assetFile.size,
              checksum: assetChecksum,
              chunkCount: 2,
            },
          },
        ]),
      );
      sdkMock.getUploadSession.mockResolvedValue(session);
      sdkMock.completeUploadSession.mockResolvedValue(response);
      const binaryUpload = vi.spyOn(utils, 'uploadBinaryRequest').mockResolvedValue({ status: 200, data: session });

      await fileUploader({ assetFile, deviceAssetId: 'resumed-upload' });

      expect(sdkMock.createUploadSession).not.toHaveBeenCalled();
      expect(sdkMock.getUploadSession).toHaveBeenCalledWith(
        { id: session.id },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(binaryUpload).toHaveBeenCalledOnce();
      expect(binaryUpload.mock.calls[0][0].url).toContain('/assetData/1');
    });

    it('retains the session record after a transient chunk failure', async () => {
      setAuthenticatedUser();
      mockAcceptedBulkCheck();
      const assetFile = createLargeFile();
      const session = createSession(assetFile);
      sdkMock.createUploadSession.mockResolvedValue(session);
      sdkMock.getUploadSession.mockResolvedValue(session);
      vi.spyOn(utils, 'uploadBinaryRequest').mockRejectedValue(new Error('network failure'));

      await fileUploader({ assetFile, deviceAssetId: 'failed-upload' });

      expect(JSON.parse(localStorage.getItem(RESUMABLE_UPLOAD_STORAGE_KEY)!)).toEqual([
        expect.objectContaining({ sessionId: session.id, scope: 'user:user-123' }),
      ]);
      expect(sdkMock.cancelUploadSession).not.toHaveBeenCalled();
    });

    it('deletes the session and clears local state on explicit cancellation', async () => {
      setAuthenticatedUser();
      mockAcceptedBulkCheck();
      const assetFile = createLargeFile();
      const session = createSession(assetFile);
      sdkMock.createUploadSession.mockResolvedValue(session);
      sdkMock.cancelUploadSession.mockResolvedValue(undefined as never);
      const binaryUpload = vi.spyOn(utils, 'uploadBinaryRequest').mockImplementation(
        ({ signal }) =>
          new Promise((_, reject) => {
            signal?.addEventListener('abort', () => reject(new AbortError()), { once: true });
          }),
      );
      const uploadPromise = fileUploader({ assetFile, deviceAssetId: 'cancelled-upload' });

      await vi.waitFor(() => expect(binaryUpload).toHaveBeenCalledOnce());
      cancelUploadRequests();
      await uploadPromise;

      expect(sdkMock.cancelUploadSession).toHaveBeenCalledWith(
        { id: session.id },
        expect.objectContaining({ headers: expect.any(Object) }),
      );
      expect(localStorage.getItem(RESUMABLE_UPLOAD_STORAGE_KEY)).toBe('[]');
    });
  });
});
