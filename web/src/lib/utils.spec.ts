import { AssetTypeEnum } from '@immich/sdk';
import { AbortError, cancelUploadRequests, getAssetUrl, semverToName, uploadBinaryRequest } from '$lib/utils';
import { assetFactory } from '@test-data/factories/asset-factory';
import { sharedLinkFactory } from '@test-data/factories/shared-link-factory';

type XhrListener = (event: Event) => void;

class MockXMLHttpRequest {
  static instance = {} as MockXMLHttpRequest;

  readyState = 4;
  status = 201;
  statusText = '';
  response = { accepted: true };
  sentData?: Blob;
  requestHeaders = new Map<string, string>();
  open = vi.fn();
  send = vi.fn((data: Blob) => {
    this.sentData = data;
  });
  abort = vi.fn(() => this.emit('abort'));
  upload = {
    addEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === 'progress') {
        this.progressListener = listener as XhrListener;
      }
    }),
  };
  #listeners = new Map<string, XhrListener[]>();
  #progressListener?: XhrListener;

  constructor() {
    MockXMLHttpRequest.instance = this;
  }

  private set progressListener(listener: XhrListener) {
    this.#progressListener = listener;
  }

  private get progressListener(): XhrListener | undefined {
    return this.#progressListener;
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    const listeners = this.#listeners.get(type) ?? [];
    listeners.push(listener as XhrListener);
    this.#listeners.set(type, listeners);
  }

  setRequestHeader(name: string, value: string) {
    this.requestHeaders.set(name, value);
  }

  emit(type: string, event: Event | Error = new Event(type)) {
    for (const listener of this.#listeners.get(type) ?? []) {
      listener(event as Event);
    }
  }

  emitProgress(loaded: number, total: number) {
    this.progressListener?.({ loaded, total } as ProgressEvent<XMLHttpRequestEventTarget>);
  }
}

describe('utils', () => {
  describe(getAssetUrl.name, () => {
    it('should return thumbnail URL for static images', () => {
      const asset = assetFactory.build({
        originalPath: 'image.jpg',
        originalMimeType: 'image/jpeg',
        type: AssetTypeEnum.Image,
      });

      const url = getAssetUrl({ asset });

      // Should return a thumbnail URL (contains /thumbnail)
      expect(url).toContain('/thumbnail');
      expect(url).toContain(asset.id);
    });

    it('should return thumbnail URL for static gifs', () => {
      const asset = assetFactory.build({
        originalPath: 'image.gif',
        originalMimeType: 'image/gif',
        type: AssetTypeEnum.Image,
      });

      const url = getAssetUrl({ asset });

      expect(url).toContain('/thumbnail');
      expect(url).toContain(asset.id);
    });

    it('should return thumbnail URL for static webp images', () => {
      const asset = assetFactory.build({
        originalPath: 'image.webp',
        originalMimeType: 'image/webp',
        type: AssetTypeEnum.Image,
      });

      const url = getAssetUrl({ asset });

      expect(url).toContain('/thumbnail');
      expect(url).toContain(asset.id);
    });

    it('should return original URL for animated gifs', () => {
      const asset = assetFactory.build({
        originalPath: 'image.gif',
        originalMimeType: 'image/gif',
        type: AssetTypeEnum.Image,
        duration: 2000,
      });

      const url = getAssetUrl({ asset });

      // Should return original URL (contains /original)
      expect(url).toContain('/original');
      expect(url).toContain(asset.id);
    });

    it('should return original URL for animated webp images', () => {
      const asset = assetFactory.build({
        originalPath: 'image.webp',
        originalMimeType: 'image/webp',
        type: AssetTypeEnum.Image,
        duration: 2000,
      });

      const url = getAssetUrl({ asset });

      expect(url).toContain('/original');
      expect(url).toContain(asset.id);
    });

    it('should return original URL for video assets with forceOriginal', () => {
      const asset = assetFactory.build({
        originalPath: 'video.mp4',
        originalMimeType: 'video/mp4',
        type: AssetTypeEnum.Video,
      });

      const url = getAssetUrl({ asset, forceOriginal: true });

      expect(url).toContain('/original');
      expect(url).toContain(asset.id);
    });

    it('should return thumbnail URL for video assets without forceOriginal', () => {
      const asset = assetFactory.build({
        originalPath: 'video.mp4',
        originalMimeType: 'video/mp4',
        type: AssetTypeEnum.Video,
      });

      const url = getAssetUrl({ asset });

      expect(url).toContain('/thumbnail');
      expect(url).toContain(asset.id);
    });

    it('should return thumbnail URL for static images in shared link even with download and showMetadata permissions', () => {
      const asset = assetFactory.build({
        originalPath: 'image.gif',
        originalMimeType: 'image/gif',
        type: AssetTypeEnum.Image,
      });
      const sharedLink = sharedLinkFactory.build({ allowDownload: true, showMetadata: true, assets: [asset] });

      const url = getAssetUrl({ asset, sharedLink });

      expect(url).toContain('/thumbnail');
      expect(url).toContain(asset.id);
    });

    it('should return original URL for animated images in shared link with download and showMetadata permissions', () => {
      const asset = assetFactory.build({
        originalPath: 'image.gif',
        originalMimeType: 'image/gif',
        type: AssetTypeEnum.Image,
        duration: 2000,
      });
      const sharedLink = sharedLinkFactory.build({ allowDownload: true, showMetadata: true, assets: [asset] });

      const url = getAssetUrl({ asset, sharedLink });

      expect(url).toContain('/original');
      expect(url).toContain(asset.id);
    });

    it('should return thumbnail URL (not original) for animated images when shared link download permission is false', () => {
      const asset = assetFactory.build({
        originalPath: 'image.gif',
        originalMimeType: 'image/gif',
        type: AssetTypeEnum.Image,
        duration: 2000,
      });
      const sharedLink = sharedLinkFactory.build({ allowDownload: false, assets: [asset] });

      const url = getAssetUrl({ asset, sharedLink });

      expect(url).toContain('/thumbnail');
      expect(url).not.toContain('/original');
      expect(url).toContain(asset.id);
    });

    it('should return thumbnail URL (not original) for animated images when shared link showMetadata permission is false', () => {
      const asset = assetFactory.build({
        originalPath: 'image.gif',
        originalMimeType: 'image/gif',
        type: AssetTypeEnum.Image,
        duration: 2000,
      });
      const sharedLink = sharedLinkFactory.build({ showMetadata: false, assets: [asset] });

      const url = getAssetUrl({ asset, sharedLink });

      expect(url).toContain('/thumbnail');
      expect(url).not.toContain('/original');
      expect(url).toContain(asset.id);
    });
  });
  describe('semverToName', () => {
    it('should not append release candidate tag if prelease is not set', () => {
      expect(semverToName({ major: 3, minor: 0, patch: 0, prerelease: null })).toEqual('v3.0.0');
    });

    it('should append release candidate if set', () => {
      expect(semverToName({ major: 3, minor: 0, patch: 0, prerelease: 0 })).toEqual('v3.0.0-rc.0');
    });
  });

  describe('uploadBinaryRequest', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('sends an octet-stream request with headers and reports progress', async () => {
      vi.stubGlobal('XMLHttpRequest', MockXMLHttpRequest);
      const progress = vi.fn();
      const data = new Blob(['chunk']);
      const promise = uploadBinaryRequest({
        url: '/assets/upload-sessions/session/assetData/0',
        data,
        headers: { 'x-immich-share-key': 'share-key', 'x-custom-header': 'custom-value' },
        onUploadProgress: progress,
      });
      const xhr = MockXMLHttpRequest.instance;

      expect(xhr.open).toHaveBeenCalledWith('PUT', '/assets/upload-sessions/session/assetData/0');
      expect(xhr.requestHeaders).toEqual(
        new Map([
          ['Content-Type', 'application/octet-stream'],
          ['x-immich-share-key', 'share-key'],
          ['x-custom-header', 'custom-value'],
        ]),
      );
      expect(xhr.sentData).toBe(data);

      xhr.emitProgress(data.size, data.size);
      xhr.emit('load');

      await expect(promise).resolves.toEqual({ data: { accepted: true }, status: 201 });
      expect(progress).toHaveBeenCalledOnce();
      expect(progress).toHaveBeenCalledWith(expect.objectContaining({ loaded: data.size, total: data.size }));
    });

    it('rejects transport errors and supports global cancellation', async () => {
      vi.stubGlobal('XMLHttpRequest', MockXMLHttpRequest);
      const errorPromise = uploadBinaryRequest({ url: '/chunk', data: new Blob(['chunk']) });
      MockXMLHttpRequest.instance.emit('error', new Error('network failure'));
      await expect(errorPromise).rejects.toThrow('network failure');

      const cancellationPromise = uploadBinaryRequest({ url: '/chunk', data: new Blob(['chunk']) });
      const xhr = MockXMLHttpRequest.instance;
      cancelUploadRequests();

      await expect(cancellationPromise).rejects.toBeInstanceOf(AbortError);
      expect(xhr.abort).toHaveBeenCalledOnce();
    });

    it('aborts when its signal is cancelled', async () => {
      vi.stubGlobal('XMLHttpRequest', MockXMLHttpRequest);
      const controller = new AbortController();
      const promise = uploadBinaryRequest({ url: '/chunk', data: new Blob(['chunk']), signal: controller.signal });
      const xhr = MockXMLHttpRequest.instance;

      controller.abort();

      await expect(promise).rejects.toBeInstanceOf(AbortError);
      expect(xhr.abort).toHaveBeenCalledOnce();
    });
  });
});
