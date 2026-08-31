import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  ASSET_UPLOAD_SESSION_CHUNK_SIZE,
  ASSET_UPLOAD_SESSION_CLEANUP_INTERVAL_MS,
  ASSET_UPLOAD_SESSION_TTL_MS,
} from 'src/constants';
import { StorageCore } from 'src/cores/storage.core';
import { OnEvent, OnJob } from 'src/decorators';
import { AssetMediaResponseDto, AssetMediaStatus } from 'src/dtos/asset-media-response.dto';
import {
  AssetMediaCreateDto,
  AssetUploadSessionCreateDto,
  AssetUploadSessionFileDto,
  AssetUploadSessionResponseDto,
  UploadFieldName,
} from 'src/dtos/asset-media.dto';
import { AuthDto } from 'src/dtos/auth.dto';
import { ImmichWorker, JobName, JobStatus, QueueName, StorageFolder } from 'src/enum';
import { LoggingRepository } from 'src/repositories/logging.repository';
import { StorageRepository } from 'src/repositories/storage.repository';
import { AssetMediaService } from 'src/services/asset-media.service';
import { UploadBody, UploadFile, UploadRequest } from 'src/types';
import { requireUploadAccess } from 'src/utils/access';
import { mimeTypes } from 'src/utils/mime-types';
import { fromChecksum } from 'src/utils/request';

const MANIFEST_VERSION = 1;
const MANIFEST_FILENAME = 'manifest.json';
const COMPLETION_FILENAME = 'completion.json';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CHUNK_INDEX_PATTERN = /^\d+$/;
const isPositiveSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

class UploadSessionCorruptException extends BadRequestException {}

type AssetUploadSessionPart = UploadFieldName.ASSET_DATA | UploadFieldName.SIDECAR_DATA;

type AssetUploadSessionManifest = {
  version: typeof MANIFEST_VERSION;
  id: string;
  ownerId: string;
  sharedLinkId?: string;
  createdAt: string;
  expiresAt: string;
  metadata: Omit<AssetUploadSessionCreateDto, 'assetData' | 'sidecarData'>;
  assetData: AssetUploadSessionFileDto;
  sidecarData?: AssetUploadSessionFileDto;
};

@Injectable()
export class AssetUploadSessionService {
  private cleanupInterval: NodeJS.Timeout | null = null;

  constructor(
    private storageRepository: StorageRepository,
    private logger: LoggingRepository,
    private assetMediaService: AssetMediaService,
  ) {
    this.logger.setContext(AssetUploadSessionService.name);
  }

  @OnEvent({ name: 'AppBootstrap', workers: [ImmichWorker.Api] })
  async onBootstrap() {
    await this.removeExpiredSessions();
    this.cleanupInterval ??= setInterval(
      () => void this.removeExpiredSessions(),
      ASSET_UPLOAD_SESSION_CLEANUP_INTERVAL_MS,
    );
  }

  @OnEvent({ name: 'AppShutdown', workers: [ImmichWorker.Api] })
  onShutdown() {
    if (!this.cleanupInterval) {
      return;
    }

    clearInterval(this.cleanupInterval);
    this.cleanupInterval = null;
  }

  @OnJob({ name: JobName.AssetUploadSessionCleanup, queue: QueueName.BackgroundTask })
  async handleCleanup(): Promise<JobStatus> {
    await this.removeExpiredSessions();
    return JobStatus.Success;
  }

  async create(auth: AuthDto, dto: AssetUploadSessionCreateDto): Promise<AssetUploadSessionResponseDto> {
    requireUploadAccess(auth);
    this.validateFileDescriptor(dto.assetData, UploadFieldName.ASSET_DATA);
    if (dto.sidecarData) {
      this.validateFileDescriptor(dto.sidecarData, UploadFieldName.SIDECAR_DATA);
    }

    const id = randomUUID();
    const now = new Date();
    const manifest: AssetUploadSessionManifest = {
      version: MANIFEST_VERSION,
      id,
      ownerId: auth.user.id,
      sharedLinkId: auth.sharedLink?.id,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ASSET_UPLOAD_SESSION_TTL_MS).toISOString(),
      metadata: this.getMetadata(dto),
      assetData: dto.assetData,
      sidecarData: dto.sidecarData,
    };

    const sessionDirectory = this.getSessionDirectory(id);
    try {
      this.storageRepository.mkdirSync(sessionDirectory);
      await this.storageRepository.createFile(
        join(sessionDirectory, MANIFEST_FILENAME),
        Buffer.from(JSON.stringify(manifest), 'utf8'),
      );
    } catch (error) {
      await this.removeDirectoryAfterFailure(sessionDirectory);
      throw error;
    }

    return this.toResponse(manifest);
  }

  async get(auth: AuthDto, id: string): Promise<AssetUploadSessionResponseDto> {
    const manifest = await this.getOwnedManifest(auth, id);
    const response = await this.toResponse(manifest);
    const completed = await this.readCompletionResult(manifest.id);
    if (completed) {
      response.completed = completed;
    }
    return response;
  }

  async uploadChunk(auth: AuthDto, id: string, part: AssetUploadSessionPart, index: number, body: Readable) {
    const manifest = await this.getOwnedManifest(auth, id);
    if (await this.readCompletionResult(manifest.id)) {
      throw new ConflictException('Upload session has already been completed');
    }

    const descriptor = this.getDescriptor(manifest, part);
    this.validateChunkIndex(descriptor, index);

    const expectedLength = this.getChunkLength(descriptor, index);
    const partDirectory = join(this.getSessionDirectory(id), part);
    const chunkPath = join(partDirectory, String(index));
    const temporaryPath = join(partDirectory, `.${index}.${randomUUID()}.tmp`);
    this.storageRepository.mkdirSync(partDirectory);

    let size = 0;
    body.on('data', (chunk: Buffer | string) => {
      size += Buffer.byteLength(chunk);
    });

    try {
      await pipeline(body, this.storageRepository.createWriteStream(temporaryPath));
      if (size !== expectedLength) {
        throw new BadRequestException(
          `Invalid chunk length for ${part} ${index}: expected ${expectedLength}, received ${size}`,
        );
      }

      try {
        await this.storageRepository.link(temporaryPath, chunkPath);
        await this.storageRepository.unlink(temporaryPath);
      } catch (error: any) {
        if (error?.code !== 'EEXIST') {
          throw error;
        }

        const [existing, incoming] = await Promise.all([
          this.storageRepository.readFile(chunkPath),
          this.storageRepository.readFile(temporaryPath),
        ]);
        if (!existing.equals(incoming)) {
          throw new ConflictException(`Chunk ${part} ${index} has already been uploaded with different data`);
        }
        await this.storageRepository.unlink(temporaryPath);
      }
    } catch (error) {
      await this.removeFileAfterFailure(temporaryPath);
      throw error;
    }

    return this.get(auth, id);
  }

  async complete(auth: AuthDto, id: string): Promise<AssetMediaResponseDto> {
    const manifest = await this.getOwnedManifest(auth, id);
    const previous = await this.readCompletionResult(manifest.id);
    if (previous) {
      return previous;
    }

    this.validateFileDescriptor(manifest.assetData, UploadFieldName.ASSET_DATA);
    if (manifest.sidecarData) {
      this.validateFileDescriptor(manifest.sidecarData, UploadFieldName.SIDECAR_DATA);
    }

    const assembledFiles: string[] = [];
    let ingested = false;
    try {
      const file = await this.assembleFile(auth, manifest, UploadFieldName.ASSET_DATA);
      assembledFiles.push(file.originalPath);

      let sidecarFile: UploadFile | undefined;
      if (manifest.sidecarData) {
        sidecarFile = await this.assembleFile(auth, manifest, UploadFieldName.SIDECAR_DATA);
        assembledFiles.push(sidecarFile.originalPath);
      }

      const response = await this.assetMediaService.uploadAsset(
        auth,
        manifest.metadata as AssetMediaCreateDto,
        file,
        sidecarFile,
      );
      ingested = true;

      const persisted = await this.persistCompletionResult(manifest.id, response);
      await this.removeConsumedChunks(manifest);
      return persisted;
    } catch (error) {
      if (!ingested) {
        await Promise.all(assembledFiles.map((path) => this.removeFileAfterFailure(path)));
      }

      if (error instanceof UploadSessionCorruptException) {
        await this.removeDirectoryAfterFailure(this.getSessionDirectory(manifest.id));
      }

      throw error;
    }
  }

  async cancel(auth: AuthDto, id: string): Promise<void> {
    const manifest = await this.getOwnedManifest(auth, id);
    await this.storageRepository.unlinkDir(this.getSessionDirectory(manifest.id), { recursive: true, force: true });
  }

  async removeExpiredSessions(now = Date.now()): Promise<number> {
    const root = this.getSessionRoot();
    let entries;
    try {
      entries = await this.storageRepository.readdirWithTypes(root);
    } catch (error: any) {
      if (error?.code === 'ENOENT') {
        return 0;
      }
      throw error;
    }

    let removed = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !UUID_PATTERN.test(entry.name)) {
        continue;
      }

      const sessionDirectory = join(root, entry.name);
      try {
        const manifest = await this.readManifest(entry.name);
        if (Date.parse(manifest.expiresAt) <= now) {
          await this.storageRepository.unlinkDir(sessionDirectory, { recursive: true, force: true });
          removed++;
        }
      } catch (error) {
        this.logger.warn(`Unable to inspect upload session ${entry.name} during cleanup`, error);
      }
    }

    return removed;
  }

  private async assembleFile(
    auth: AuthDto,
    manifest: AssetUploadSessionManifest,
    part: AssetUploadSessionPart,
  ): Promise<UploadFile> {
    const descriptor = this.getDescriptor(manifest, part);
    const chunkPaths = Array.from({ length: descriptor.chunkCount }, (_, index) =>
      join(this.getSessionDirectory(manifest.id), part, String(index)),
    );

    for (const [index, chunkPath] of chunkPaths.entries()) {
      let stat;
      try {
        stat = await this.storageRepository.stat(chunkPath);
      } catch (error: any) {
        if (error?.code === 'ENOENT') {
          throw new ConflictException(`Upload session is missing ${part} chunk ${index}`);
        }
        throw error;
      }

      if (!stat.isFile() || stat.size !== this.getChunkLength(descriptor, index)) {
        throw new UploadSessionCorruptException(`Invalid ${part} chunk ${index}`);
      }
    }

    const file: UploadFile = {
      uuid: randomUUID(),
      checksum: fromChecksum(descriptor.checksum),
      originalPath: '',
      originalName: descriptor.name,
      size: descriptor.size,
    };
    const uploadRequest: UploadRequest = {
      auth,
      body: manifest.metadata as UploadBody,
      fieldName: part,
      file,
    };
    const uploadFolder = this.assetMediaService.getUploadFolder(uploadRequest);
    this.storageRepository.mkdirSync(uploadFolder);
    file.originalPath = join(uploadFolder, this.assetMediaService.getUploadFilename(uploadRequest));

    try {
      await pipeline(
        Readable.from(this.readChunks(chunkPaths)),
        this.storageRepository.createWriteStream(file.originalPath),
      );

      const stat = await this.storageRepository.stat(file.originalPath);
      const checksum = await this.getFileChecksum(file.originalPath);
      if (stat.size !== descriptor.size || !checksum.equals(fromChecksum(descriptor.checksum))) {
        throw new UploadSessionCorruptException(`Checksum mismatch for ${part}`);
      }
      file.checksum = checksum;
      return file;
    } catch (error) {
      await this.removeFileAfterFailure(file.originalPath);
      throw error;
    }
  }

  private async *readChunks(paths: string[]) {
    for (const path of paths) {
      yield await this.storageRepository.readFile(path);
    }
  }

  private async getFileChecksum(path: string): Promise<Buffer> {
    const hash = createHash('sha1');
    await pipeline(this.storageRepository.createPlainReadStream(path), hash);
    return hash.digest();
  }

  private async persistCompletionResult(id: string, response: AssetMediaResponseDto): Promise<AssetMediaResponseDto> {
    try {
      await this.storageRepository.createFile(
        join(this.getSessionDirectory(id), COMPLETION_FILENAME),
        Buffer.from(JSON.stringify(response), 'utf8'),
      );
      return response;
    } catch (error: any) {
      if (error?.code !== 'EEXIST') {
        throw error;
      }

      return (await this.readCompletionResult(id)) || response;
    }
  }

  private async readCompletionResult(id: string): Promise<AssetMediaResponseDto | undefined> {
    try {
      const value = await this.storageRepository.readJsonFile<AssetMediaResponseDto>(
        join(this.getSessionDirectory(id), COMPLETION_FILENAME),
      );
      if (!value || !UUID_PATTERN.test(value.id) || !Object.values(AssetMediaStatus).includes(value.status)) {
        throw new Error('Invalid upload completion result');
      }
      return value;
    } catch (error: any) {
      if (error?.code === 'ENOENT') {
        return undefined;
      }
      if (error instanceof BadRequestException) {
        throw error;
      }
      throw new BadRequestException('Invalid upload completion result');
    }
  }

  private async removeConsumedChunks(manifest: AssetUploadSessionManifest) {
    await Promise.all(
      [UploadFieldName.ASSET_DATA, manifest.sidecarData && UploadFieldName.SIDECAR_DATA]
        .filter((part): part is AssetUploadSessionPart => Boolean(part))
        .map((part) =>
          this.storageRepository.unlinkDir(join(this.getSessionDirectory(manifest.id), part), {
            recursive: true,
            force: true,
          }),
        ),
    );
  }

  private async getOwnedManifest(auth: AuthDto, id: string) {
    requireUploadAccess(auth);
    const manifest = await this.readManifest(id);
    if (manifest.ownerId !== auth.user.id || manifest.sharedLinkId !== auth.sharedLink?.id) {
      throw new NotFoundException('Upload session not found');
    }

    if (Date.parse(manifest.expiresAt) <= Date.now()) {
      await this.storageRepository.unlinkDir(this.getSessionDirectory(id), { recursive: true, force: true });
      throw new NotFoundException('Upload session has expired');
    }

    return manifest;
  }

  private async readManifest(id: string): Promise<AssetUploadSessionManifest> {
    if (!UUID_PATTERN.test(id)) {
      throw new NotFoundException('Upload session not found');
    }

    try {
      const value = await this.storageRepository.readJsonFile<AssetUploadSessionManifest>(
        join(this.getSessionDirectory(id), MANIFEST_FILENAME),
      );
      if (value.version !== MANIFEST_VERSION || value.id !== id || !value.ownerId || !value.expiresAt) {
        throw new Error('Invalid upload session manifest');
      }
      const fileCreatedAt = new Date(value.metadata.fileCreatedAt);
      const fileModifiedAt = new Date(value.metadata.fileModifiedAt);
      if (Number.isNaN(fileCreatedAt.getTime()) || Number.isNaN(fileModifiedAt.getTime())) {
        throw new TypeError('Invalid upload session metadata');
      }

      return {
        ...value,
        metadata: {
          ...value.metadata,
          fileCreatedAt,
          fileModifiedAt,
        },
      };
    } catch (error: any) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      if (error?.code === 'ENOENT') {
        throw new NotFoundException('Upload session not found');
      }
      throw new BadRequestException('Invalid upload session manifest');
    }
  }

  private getSessionRoot() {
    return StorageCore.getBaseFolder(StorageFolder.UploadSession);
  }

  private getSessionDirectory(id: string) {
    return join(this.getStorageFolder(), id);
  }

  private getStorageFolder() {
    return this.getSessionRoot();
  }

  private getMetadata(
    dto: AssetUploadSessionCreateDto,
  ): Omit<AssetUploadSessionCreateDto, 'assetData' | 'sidecarData'> {
    const { assetData: _, sidecarData: __, ...metadata } = dto;
    return metadata;
  }

  private getDescriptor(manifest: AssetUploadSessionManifest, part: AssetUploadSessionPart) {
    if (part === UploadFieldName.ASSET_DATA) {
      return manifest.assetData;
    }
    if (manifest.sidecarData) {
      return manifest.sidecarData;
    }
    throw new BadRequestException('This upload session does not contain a sidecar file');
  }

  private validateFileDescriptor(descriptor: AssetUploadSessionFileDto, part: AssetUploadSessionPart) {
    if (
      !descriptor ||
      typeof descriptor.name !== 'string' ||
      descriptor.name.length === 0 ||
      descriptor.name.length > 255 ||
      !isPositiveSafeInteger(descriptor.size) ||
      !isPositiveSafeInteger(descriptor.chunkCount) ||
      typeof descriptor.checksum !== 'string' ||
      (!/^[a-f\d]{40}$/i.test(descriptor.checksum) && !/^[A-Za-z\d+/]{27}=$/.test(descriptor.checksum))
    ) {
      throw new BadRequestException(`Invalid ${part} descriptor`);
    }
    if (descriptor.name.includes('/') || descriptor.name.includes('\\') || descriptor.name.includes('\0')) {
      throw new BadRequestException(`Invalid ${part} filename`);
    }
    if (descriptor.chunkCount !== Math.ceil(descriptor.size / ASSET_UPLOAD_SESSION_CHUNK_SIZE)) {
      throw new BadRequestException(`Invalid ${part} chunk count`);
    }
    if (part === UploadFieldName.ASSET_DATA && !mimeTypes.isAsset(descriptor.name)) {
      throw new BadRequestException(`Unsupported asset type ${descriptor.name}`);
    }
    if (part === UploadFieldName.SIDECAR_DATA && !mimeTypes.isSidecar(descriptor.name)) {
      throw new BadRequestException(`Unsupported sidecar type ${descriptor.name}`);
    }
  }

  private validateChunkIndex(descriptor: AssetUploadSessionFileDto, index: number) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= descriptor.chunkCount) {
      throw new BadRequestException(`Invalid chunk index ${index}`);
    }
  }

  private getChunkLength(descriptor: AssetUploadSessionFileDto, index: number) {
    const remaining = descriptor.size - index * ASSET_UPLOAD_SESSION_CHUNK_SIZE;
    return Math.min(ASSET_UPLOAD_SESSION_CHUNK_SIZE, remaining);
  }

  private async toResponse(manifest: AssetUploadSessionManifest): Promise<AssetUploadSessionResponseDto> {
    const assetData = await this.toFileStatus(manifest, UploadFieldName.ASSET_DATA);
    const sidecarData = manifest.sidecarData
      ? await this.toFileStatus(manifest, UploadFieldName.SIDECAR_DATA)
      : undefined;

    return {
      id: manifest.id,
      chunkSize: ASSET_UPLOAD_SESSION_CHUNK_SIZE,
      expiresAt: manifest.expiresAt,
      assetData,
      sidecarData,
    };
  }

  private async toFileStatus(manifest: AssetUploadSessionManifest, part: AssetUploadSessionPart) {
    const descriptor = this.getDescriptor(manifest, part);
    let entries: string[];
    try {
      entries = await this.storageRepository.readdir(join(this.getSessionDirectory(manifest.id), part));
    } catch (error: any) {
      if (error?.code === 'ENOENT') {
        entries = [];
      } else {
        throw error;
      }
    }

    const acceptedChunkIndexes: number[] = [];
    for (const entry of entries) {
      if (!CHUNK_INDEX_PATTERN.test(entry)) {
        continue;
      }

      const index = Number(entry);
      if (index >= descriptor.chunkCount || !Number.isSafeInteger(index)) {
        continue;
      }

      try {
        const stat = await this.storageRepository.stat(join(this.getSessionDirectory(manifest.id), part, entry));
        if (stat.isFile() && stat.size === this.getChunkLength(descriptor, index)) {
          acceptedChunkIndexes.push(index);
        }
      } catch (error: any) {
        if (error?.code !== 'ENOENT') {
          throw error;
        }
      }
    }

    acceptedChunkIndexes.sort((a, b) => a - b);
    return { ...descriptor, acceptedChunkIndexes };
  }

  private async removeDirectoryAfterFailure(directory: string) {
    try {
      await this.storageRepository.unlinkDir(directory, { recursive: true, force: true });
    } catch (cleanupError) {
      this.logger.error(`Unable to clean up failed upload session directory ${directory}`, cleanupError);
    }
  }

  private async removeFileAfterFailure(filepath: string) {
    try {
      await this.storageRepository.unlink(filepath);
    } catch (cleanupError) {
      this.logger.warn(`Unable to clean up temporary upload chunk ${filepath}`, cleanupError);
    }
  }
}
