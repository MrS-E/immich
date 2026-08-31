import {
  cancelUploadSession,
  checkBulkUpload,
  completeUploadSession,
  createUploadSession,
  getBaseUrl,
  getUploadSession,
  isHttpError,
  AssetMediaStatus,
  AssetUploadAction,
  type AssetMediaResponseDto,
  type AssetUploadSessionCreateDto,
  type AssetUploadSessionFileDto,
  type AssetUploadSessionResponseDto,
  type AssetVisibility,
} from '@immich/sdk';
import { toastManager } from '@immich/ui';
import { tick } from 'svelte';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { uploadManager } from '$lib/managers/upload-manager.svelte';
import { addAssetsToAlbums } from '$lib/services/album.service';
import { uploadAssetsStore } from '$lib/stores/upload';
import { UploadState } from '$lib/types';
import { AbortError, registerUploadCancellation, uploadBinaryRequest, uploadRequest } from '$lib/utils';
import { ExecutorQueue } from '$lib/utils/executor-queue';
import { asQueryString } from '$lib/utils/shared-links';
import { handleError } from './handle-error';

export const uploadExecutionQueue = new ExecutorQueue({ concurrency: 2 });

// Keep this in sync with the server's negotiated initial chunk size. The value returned
// by session initialization is used for all subsequent slicing and progress accounting.
export const ASSET_UPLOAD_SESSION_CHUNK_SIZE = 10 * 1024 * 1024;
export const ASSET_UPLOAD_SESSION_THRESHOLD = ASSET_UPLOAD_SESSION_CHUNK_SIZE;

export const RESUMABLE_UPLOAD_STORAGE_KEY = 'immich-upload-sessions';
const SESSION_REJECTED_STATUS_CODES = new Set([400, 401, 403, 404, 409, 410]);

type UploadHeaders = Record<string, string>;

type UploadResumeRecord = {
  sessionId: string;
  scope: string;
  expiresAt: string;
  assetData: AssetUploadSessionFileDto;
  sidecarData?: AssetUploadSessionFileDto;
};

type FilePickerParam = { multiple?: boolean; extensions?: string[] };
type FileUploadParam = { multiple?: boolean; albumId?: string; extraHeaders?: UploadHeaders };

const isUploadSessionFile = (value: unknown): value is AssetUploadSessionFileDto => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const file = value as Partial<AssetUploadSessionFileDto>;
  const { size, chunkCount } = file;
  return (
    typeof file.name === 'string' &&
    file.name.length > 0 &&
    typeof size === 'number' &&
    Number.isSafeInteger(size) &&
    size > 0 &&
    typeof file.checksum === 'string' &&
    file.checksum.length > 0 &&
    typeof chunkCount === 'number' &&
    Number.isSafeInteger(chunkCount) &&
    chunkCount > 0
  );
};

const isUploadResumeRecord = (value: unknown): value is UploadResumeRecord => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const record = value as Partial<UploadResumeRecord>;
  return (
    typeof record.sessionId === 'string' &&
    record.sessionId.length > 0 &&
    typeof record.scope === 'string' &&
    typeof record.expiresAt === 'string' &&
    Number.isFinite(Date.parse(record.expiresAt)) &&
    isUploadSessionFile(record.assetData) &&
    (record.sidecarData === undefined || isUploadSessionFile(record.sidecarData))
  );
};

const getStoredResumeRecords = (): UploadResumeRecord[] => {
  try {
    const value = localStorage.getItem(RESUMABLE_UPLOAD_STORAGE_KEY);
    if (!value) {
      return [];
    }

    const records: unknown = JSON.parse(value);
    if (!Array.isArray(records)) {
      return [];
    }

    const validRecords = records.filter(isUploadResumeRecord);
    if (validRecords.length !== records.length) {
      try {
        localStorage.setItem(RESUMABLE_UPLOAD_STORAGE_KEY, JSON.stringify(validRecords));
      } catch {
        // Browser storage can be unavailable or full.
      }
    }
    return validRecords;
  } catch {
    return [];
  }
};

const setStoredResumeRecords = (records: UploadResumeRecord[]) => {
  try {
    localStorage.setItem(RESUMABLE_UPLOAD_STORAGE_KEY, JSON.stringify(records));
  } catch {
    // Browser storage can be unavailable or full. The server session remains resumable in that case.
  }
};

const removeStoredResumeRecord = (sessionId: string) => {
  const records = getStoredResumeRecords();
  setStoredResumeRecords(records.filter((record) => record.sessionId !== sessionId));
};

const storeResumeRecord = (record: UploadResumeRecord) => {
  const records = getStoredResumeRecords().filter((stored) => stored.sessionId !== record.sessionId);
  records.push(record);
  setStoredResumeRecords(records);
};

const getUploadScope = () => {
  const params = authManager.params;
  if (authManager.isSharedLink) {
    return `shared:${params.slug ?? ''}:${params.key ?? ''}`;
  }

  return `user:${authManager.authenticated ? authManager.user.id : 'anonymous'}`;
};

const getUploadHeaders = (extraHeaders?: UploadHeaders): UploadHeaders => {
  const { key, slug } = authManager.params;
  return {
    ...(key && { 'x-immich-share-key': key }),
    ...(slug && { 'x-immich-share-slug': slug }),
    ...extraHeaders,
  };
};

const getSessionRequestOptions = (headers: UploadHeaders, signal?: AbortSignal) => ({
  headers,
  signal,
});

const getSessionParams = () => authManager.params;

const toAssetMediaResponse = (response: { id: string; status: string }): AssetMediaResponseDto => ({
  id: response.id,
  status: response.status as AssetMediaStatus,
});

const getChunkUrl = (sessionId: string, part: 'assetData' | 'sidecarData', index: number) => {
  const queryParams = asQueryString(getSessionParams());
  const path = `/assets/upload-sessions/${encodeURIComponent(sessionId)}/${part}/${index}`;
  return getBaseUrl() + path + (queryParams ? `?${queryParams}` : '');
};

const getChunkCount = (file: File, chunkSize = ASSET_UPLOAD_SESSION_CHUNK_SIZE) => Math.ceil(file.size / chunkSize);

const getFileDescriptor = (file: File, checksum: string): AssetUploadSessionFileDto => ({
  name: file.name,
  size: file.size,
  checksum,
  chunkCount: getChunkCount(file),
});

const sameDescriptor = (left: AssetUploadSessionFileDto, right: AssetUploadSessionFileDto) =>
  left.name === right.name &&
  left.size === right.size &&
  left.checksum === right.checksum &&
  left.chunkCount === right.chunkCount;

const isSessionRejected = (error: unknown) => {
  if (isHttpError(error)) {
    return SESSION_REJECTED_STATUS_CODES.has(error.status);
  }

  return (
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    typeof error.statusCode === 'number' &&
    SESSION_REJECTED_STATUS_CODES.has(error.statusCode)
  );
};

const getAcceptedBytes = (file: File, acceptedChunkIndexes: number[], chunkSize: number) => {
  let bytes = 0;
  for (const index of acceptedChunkIndexes) {
    if (Number.isSafeInteger(index) && index >= 0 && index < getChunkCount(file, chunkSize)) {
      bytes += Math.min(chunkSize, file.size - index * chunkSize);
    }
  }
  return bytes;
};

export const openFilePicker = async (options: FilePickerParam = {}) => {
  const { multiple = true, extensions } = options;

  return new Promise<File[]>((resolve, reject) => {
    try {
      const fileSelector = document.createElement('input');

      fileSelector.type = 'file';
      fileSelector.multiple = multiple;

      if (extensions) {
        fileSelector.accept = extensions.join(',');
      }

      fileSelector.addEventListener(
        'change',
        (e: Event) => {
          fileSelector.remove();

          const target = e.target as HTMLInputElement;
          if (!target.files) {
            return;
          }

          const files = Array.from(target.files);
          resolve(files);
        },
        { passive: true },
      );

      fileSelector.addEventListener('cancel', () => fileSelector.remove(), { passive: true });

      // Safari requires the file selector to be mounted
      fileSelector.hidden = true;
      document.body.append(fileSelector);
      fileSelector.click();
    } catch (error) {
      console.log('Error selecting file', error);
      reject(error);
    }
  });
};

export const openFileUploadDialog = async (options: FileUploadParam = {}) => {
  const { albumId, multiple = true, extraHeaders } = options;
  const extensions = [...uploadManager.getExtensions(), ...uploadManager.getSidecarExtensions()];
  const files = await openFilePicker({
    multiple,
    extensions,
  });

  return fileUploadHandler({ files, albumId, extraHeaders });
};

type FileUploadHandlerParams = Omit<FileUploaderParams, 'deviceAssetId' | 'assetFile'> & {
  files: File[];
};

export const fileUploadHandler = async ({
  files,
  albumId,
  isLockedAssets = false,
  extraHeaders,
}: FileUploadHandlerParams): Promise<string[]> => {
  const extensions = uploadManager.getExtensions();
  const sidecarExtensions = uploadManager.getSidecarExtensions();
  const sidecarFiles = files.filter((file) =>
    sidecarExtensions.some((extension) => file.name.toLowerCase().endsWith(extension)),
  );
  const usedSidecars = new Set<File>();
  const promises = [];
  for (const file of files) {
    const name = file.name.toLowerCase();
    if (extensions.some((extension) => name.endsWith(extension))) {
      const deviceAssetId = getDeviceAssetId(file);
      const sidecarFile = sidecarFiles.find(
        (candidate) => !usedSidecars.has(candidate) && getAssetName(candidate.name) === getAssetName(file.name),
      );
      if (sidecarFile) {
        usedSidecars.add(sidecarFile);
      }

      uploadAssetsStore.addItem({ id: deviceAssetId, file, albumId });
      promises.push(
        uploadExecutionQueue.addTask(() =>
          fileUploader({ deviceAssetId, assetFile: file, sidecarFile, albumId, isLockedAssets, extraHeaders }),
        ),
      );
    } else if (!sidecarFiles.includes(file)) {
      toastManager.warning(get(t)('unsupported_file_type', { values: { file: file.name, type: file.type } }), {
        timeout: 10_000,
      });
    }
  }

  const results = await Promise.all(promises);
  return results.filter((result): result is string => !!result);
};

function getDeviceAssetId(asset: File) {
  return 'web-' + asset.name + '-' + asset.lastModified;
}

function getAssetName(name: string) {
  const extensionIndex = name.lastIndexOf('.');
  return (extensionIndex === -1 ? name : name.slice(0, extensionIndex)).toLowerCase();
}

function hashFile(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const worker = new Worker(new URL('$lib/workers/hash-file.ts', import.meta.url), { type: 'module' });

    worker.addEventListener('message', ({ data }: MessageEvent<{ result?: string; error?: string }>) => {
      worker.terminate();

      if (data.error) {
        reject(new Error(data.error));
      } else {
        resolve(data.result!);
      }
    });

    worker.addEventListener('error', (event) => {
      worker.terminate();

      reject(new Error(event.message));
    });

    worker.postMessage(file);
  });
}

type FileUploaderParams = {
  assetFile: File;
  sidecarFile?: File;
  albumId?: string;
  replaceAssetId?: string;
  isLockedAssets?: boolean;
  extraHeaders?: UploadHeaders;
  // TODO rework the asset uploader and remove this
  deviceAssetId: string;
};

const getSessionResponseData = <T>(response: T | { data: T }): T => {
  if (typeof response === 'object' && response !== null && 'data' in response) {
    const data = response.data;
    if (typeof data === 'object' && data !== null && 'data' in data && 'status' in data) {
      return data.data as T;
    }
    return data as T;
  }
  return response as T;
};

const getSessionRecord = (
  scope: string,
  assetData: AssetUploadSessionFileDto,
  sidecarData?: AssetUploadSessionFileDto,
) => {
  const now = Date.now();
  const records = getStoredResumeRecords();
  let matched: UploadResumeRecord | undefined;

  for (const record of records) {
    if (Date.parse(record.expiresAt) <= now) {
      continue;
    }

    if (
      !matched &&
      record.scope === scope &&
      sameDescriptor(record.assetData, assetData) &&
      (record.sidecarData ? sidecarData && sameDescriptor(record.sidecarData, sidecarData) : !sidecarData)
    ) {
      matched = record;
    }
  }

  const activeRecords = records.filter((record) => Date.parse(record.expiresAt) > now);
  if (activeRecords.length !== records.length) {
    setStoredResumeRecords(activeRecords);
  }

  return matched;
};

type SessionFile = {
  file: File;
  part: 'assetData' | 'sidecarData';
};

const uploadSessionFile = async ({
  sessionId,
  session,
  sessionFile,
  headers,
  signal,
  baseProgress,
  totalSize,
  updateProgress,
}: {
  sessionId: string;
  session: AssetUploadSessionResponseDto;
  sessionFile: SessionFile;
  headers: UploadHeaders;
  signal: AbortSignal;
  baseProgress: number;
  totalSize: number;
  updateProgress: (loaded: number, total: number) => void;
}): Promise<AssetMediaResponseDto | undefined> => {
  const { file, part } = sessionFile;
  const chunkSize = session.chunkSize;
  const status = session[part];
  if (!status) {
    throw new Error(`Upload session is missing ${part} status`);
  }

  const accepted = new Set(status.acceptedChunkIndexes);
  let completedBytes = getAcceptedBytes(file, [...accepted], chunkSize);
  updateProgress(baseProgress + completedBytes, totalSize);

  for (let index = 0; index < getChunkCount(file, chunkSize); index++) {
    if (accepted.has(index)) {
      continue;
    }

    const offset = index * chunkSize;
    const chunk = file.slice(offset, Math.min(offset + chunkSize, file.size));
    let activeBytes = 0;
    try {
      await uploadBinaryRequest({
        url: getChunkUrl(sessionId, part, index),
        data: chunk,
        headers,
        signal,
        onUploadProgress: (event) => {
          activeBytes = Math.min(event.loaded, chunk.size);
          updateProgress(baseProgress + completedBytes + activeBytes, totalSize);
        },
      });
    } catch (error) {
      if (error instanceof AbortError || (error instanceof Error && error.name === 'AbortError')) {
        throw error;
      }

      // A request can reach the server while its response is lost. Reconcile before
      // reporting the failure so a subsequent retry never uploads an accepted chunk.
      try {
        const reconciled = getSessionResponseData(
          await getUploadSession(
            { ...getSessionParams(), id: sessionId },
            getSessionRequestOptions(headers, signal),
          ),
        );
        if (reconciled.completed) {
          return toAssetMediaResponse(reconciled.completed);
        }
        if (reconciled[part]?.acceptedChunkIndexes.includes(index)) {
          accepted.add(index);
          completedBytes += chunk.size;
          updateProgress(baseProgress + completedBytes, totalSize);
          continue;
        }
      } catch {
        // Preserve the original transport error. The persisted session remains resumable.
      }

      throw error;
    }

    accepted.add(index);
    completedBytes += chunk.size;
    updateProgress(baseProgress + completedBytes, totalSize);
  }

  return;
};

const uploadResumableAsset = async ({
  assetFile,
  sidecarFile,
  assetChecksum,
  sidecarChecksum,
  fileCreatedAt,
  isLockedAssets,
  extraHeaders,
  updateProgress,
}: {
  assetFile: File;
  sidecarFile?: File;
  assetChecksum: string;
  sidecarChecksum?: string;
  fileCreatedAt: string;
  isLockedAssets: boolean;
  extraHeaders?: UploadHeaders;
  updateProgress: (loaded: number, total: number) => void;
}): Promise<AssetMediaResponseDto> => {
  const assetData = getFileDescriptor(assetFile, assetChecksum);
  const sidecarData = sidecarFile && sidecarChecksum ? getFileDescriptor(sidecarFile, sidecarChecksum) : undefined;
  const headers = getUploadHeaders(extraHeaders);
  const scope = getUploadScope();
  const controller = new AbortController();
  let sessionId: string | undefined;
  let explicitlyCancelled = false;

  const cancelSession = (id: string) => {
    removeStoredResumeRecord(id);
    return cancelUploadSession({ ...getSessionParams(), id }, { headers }).catch(() => {});
  };

  const createSession = async () =>
    getSessionResponseData(
      await createUploadSession(
        {
          ...getSessionParams(),
          assetUploadSessionCreateDto: {
            assetData,
            sidecarData,
            fileCreatedAt,
            fileModifiedAt: fileCreatedAt,
            isFavorite: false,
            ...(isLockedAssets && { visibility: 'locked' as AssetVisibility }),
          } satisfies AssetUploadSessionCreateDto,
        },
        getSessionRequestOptions(headers, controller.signal),
      ),
    );

  const unregisterCancellation = registerUploadCancellation(() => {
    explicitlyCancelled = true;
    controller.abort();
    if (sessionId) {
      void cancelSession(sessionId);
    }
  });

  try {
    const stored = getSessionRecord(scope, assetData, sidecarData);
    let session: AssetUploadSessionResponseDto;

    if (stored) {
      sessionId = stored.sessionId;
      try {
        session = getSessionResponseData(
          await getUploadSession(
            { ...getSessionParams(), id: sessionId },
            getSessionRequestOptions(headers, controller.signal),
          ),
        );
        if (
          !sameDescriptor(session.assetData, assetData) ||
          Boolean(session.sidecarData) !== Boolean(sidecarData) ||
          (sidecarData && (!session.sidecarData || !sameDescriptor(session.sidecarData, sidecarData)))
        ) {
          await cancelSession(sessionId);
          session = await createSession();
          sessionId = session.id;
        }
      } catch (error) {
        if (!isSessionRejected(error)) {
          throw error;
        }

        removeStoredResumeRecord(sessionId);
        session = await createSession();
        sessionId = session.id;
      }
    } else {
      session = await createSession();
      sessionId = session.id;
    }

    if (explicitlyCancelled) {
      await cancelSession(sessionId);
      throw new AbortError();
    }

    if (session.completed) {
      removeStoredResumeRecord(session.id);
      return toAssetMediaResponse(session.completed);
    }

    if (!sessionId || !Number.isSafeInteger(session.chunkSize) || session.chunkSize <= 0) {
      throw new Error('Invalid upload session response');
    }

    storeResumeRecord({
      sessionId,
      scope,
      expiresAt: session.expiresAt,
      assetData,
      sidecarData,
    });

    const totalSize = assetFile.size + (sidecarFile?.size ?? 0);
    const completedAsset = await uploadSessionFile({
      sessionId,
      session,
      sessionFile: { file: assetFile, part: 'assetData' },
      headers,
      signal: controller.signal,
      baseProgress: 0,
      totalSize,
      updateProgress,
    });
    if (completedAsset) {
      removeStoredResumeRecord(sessionId);
      return completedAsset;
    }

    if (sidecarFile && sidecarData) {
      const completedSidecar = await uploadSessionFile({
        sessionId,
        session,
        sessionFile: { file: sidecarFile, part: 'sidecarData' },
        headers,
        signal: controller.signal,
        baseProgress: assetFile.size,
        totalSize,
        updateProgress,
      });
      if (completedSidecar) {
        removeStoredResumeRecord(sessionId);
        return completedSidecar;
      }
    }

    const response = getSessionResponseData(
      await completeUploadSession(
        { ...getSessionParams(), id: sessionId },
        getSessionRequestOptions(headers, controller.signal),
      ),
    );
    removeStoredResumeRecord(sessionId);
    updateProgress(totalSize, totalSize);
    return response;
  } catch (error) {
    if (sessionId && (explicitlyCancelled || isSessionRejected(error))) {
      removeStoredResumeRecord(sessionId);
    }
    throw error;
  } finally {
    unregisterCancellation();
  }
};

// TODO: should probably use the @api SDK
export async function fileUploader({
  assetFile,
  sidecarFile,
  deviceAssetId,
  albumId,
  isLockedAssets = false,
  extraHeaders,
}: FileUploaderParams): Promise<string | undefined> {
  const fileCreatedAt = new Date(assetFile.lastModified).toISOString();
  const $t = get(t);
  const wasInitiallyLoggedIn = !!authManager.authenticated;

  uploadAssetsStore.markStarted(deviceAssetId);

  try {
    const formData = new FormData();
    for (const [key, value] of Object.entries({
      fileCreatedAt,
      fileModifiedAt: new Date(assetFile.lastModified).toISOString(),
      isFavorite: 'false',
      assetData: new File([assetFile], assetFile.name),
    })) {
      formData.append(key, value);
    }

    if (sidecarFile) {
      formData.append('sidecarData', new File([sidecarFile], sidecarFile.name));
    }

    if (isLockedAssets) {
      formData.append('visibility', 'locked');
    }

    let responseData: (AssetMediaResponseDto & { isTrashed?: boolean }) | undefined;
    const shouldUseResumableUpload =
      assetFile.size >= ASSET_UPLOAD_SESSION_THRESHOLD || (sidecarFile?.size ?? 0) >= ASSET_UPLOAD_SESSION_THRESHOLD;
    let checksum: string | undefined;
    let sidecarChecksum: string | undefined;

    if (!authManager.isSharedLink || shouldUseResumableUpload) {
      uploadAssetsStore.updateItem(deviceAssetId, { message: $t('asset_hashing') });
      await tick();
      try {
        checksum = await hashFile(assetFile);

        if (!authManager.isSharedLink) {
          const {
            results: [checkUploadResult],
          } = getSessionResponseData(
            await checkBulkUpload(
              { assetBulkUploadCheckDto: { assets: [{ id: assetFile.name, checksum }] } },
              { headers: getUploadHeaders(extraHeaders) },
            ),
          );
          if (checkUploadResult.action === AssetUploadAction.Reject && checkUploadResult.assetId) {
            responseData = {
              status: AssetMediaStatus.Duplicate,
              id: checkUploadResult.assetId,
              isTrashed: checkUploadResult.isTrashed,
            };
          }
        }

        if (shouldUseResumableUpload && sidecarFile) {
          sidecarChecksum = await hashFile(sidecarFile);
        }
      } catch (error) {
        console.error(`Error calculating sha1 file=${assetFile.name})`, error);
        checksum = undefined;
      }
    }

    if (!responseData && shouldUseResumableUpload && checksum && (!sidecarFile || sidecarChecksum)) {
      uploadAssetsStore.updateItem(deviceAssetId, { message: $t('asset_uploading') });
      responseData = await uploadResumableAsset({
        assetFile,
        sidecarFile,
        assetChecksum: checksum,
        sidecarChecksum,
        fileCreatedAt,
        isLockedAssets,
        extraHeaders,
        updateProgress: (loaded, total) => uploadAssetsStore.updateProgress(deviceAssetId, loaded, total),
      });
    } else if (!responseData) {
      const queryParams = asQueryString(authManager.params);

      uploadAssetsStore.updateItem(deviceAssetId, { message: $t('asset_uploading') });
      const response = await uploadRequest<AssetMediaResponseDto>({
        url: getBaseUrl() + '/assets' + (queryParams ? `?${queryParams}` : ''),
        data: formData,
        headers: getUploadHeaders(extraHeaders),
        onUploadProgress: (event) => uploadAssetsStore.updateProgress(deviceAssetId, event.loaded, event.total),
      });

      if (![200, 201].includes(response.status)) {
        throw new Error($t('errors.unable_to_upload_file'));
      }

      responseData = response.data;
    }

    if (responseData.status === AssetMediaStatus.Duplicate) {
      uploadAssetsStore.track('duplicate');
    } else {
      uploadAssetsStore.track('success');
    }

    if (albumId && !authManager.isSharedLink) {
      uploadAssetsStore.updateItem(deviceAssetId, { message: $t('asset_adding_to_album') });
      await addAssetsToAlbums([albumId], [responseData.id], { notify: false });
      uploadAssetsStore.updateItem(deviceAssetId, { message: $t('asset_added_to_album') });
    }

    uploadAssetsStore.updateItem(deviceAssetId, {
      state: responseData.status === AssetMediaStatus.Duplicate ? UploadState.DUPLICATED : UploadState.DONE,
      assetId: responseData.id,
      isTrashed: responseData.isTrashed,
    });

    if (responseData.status !== AssetMediaStatus.Duplicate) {
      setTimeout(() => {
        uploadAssetsStore.removeItem(deviceAssetId);
      }, 1000);
    }

    return responseData.id;
  } catch (error) {
    if (error instanceof AbortError || (error instanceof Error && error.name === 'AbortError')) {
      return;
    }

    // If the user store no longer holds a user, it means they have logged out
    // In this case don't bother reporting any errors.
    if (wasInitiallyLoggedIn && !authManager.authenticated) {
      return;
    }

    const errorMessage = handleError(error, $t('errors.unable_to_upload_file'));
    uploadAssetsStore.track('error');
    uploadAssetsStore.updateItem(deviceAssetId, { state: UploadState.ERROR, error: errorMessage });
    return;
  }
}
