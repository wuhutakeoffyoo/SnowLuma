// FlashTransferApi — 闪传（fileset）业务编排。
// 复用 OIDB 基础设施（invokeOidb），协议层在 @snowluma/protocol/oidb-services/flash-transfer/。

import type { BridgeContext } from '../bridge-context';
import { resolveSelfUid } from './shared';
import type { FlashFileEntry } from '@snowluma/proto-defs/oidb-actions/flash-transfer';
import { GetFilesetDetail } from '@snowluma/protocol/oidb-services/flash-transfer/get-fileset-detail';
import { ListFilesets } from '@snowluma/protocol/oidb-services/flash-transfer/list-filesets';
import { GetDownloadUrl } from '@snowluma/protocol/oidb-services/flash-transfer/get-download-url';
import { GetFlashDownload } from '@snowluma/protocol/oidb-services/flash-transfer/get-flash-download';
import { DeleteFlashFile } from '@snowluma/protocol/oidb-services/flash-transfer/delete-file';
import { RenameFlashFile } from '@snowluma/protocol/oidb-services/flash-transfer/rename-file';
import {
    ApplyFileset,
    FLASH_UPLOAD_SCENE_AIO_FILE_SELECTOR,
} from '@snowluma/protocol/oidb-services/flash-transfer/apply-fileset';
import { CommitFile } from '@snowluma/protocol/oidb-services/flash-transfer/commit-file';
import { CompleteFileset } from '@snowluma/protocol/oidb-services/flash-transfer/complete-fileset';
import { SetFilesetStatus } from '@snowluma/protocol/oidb-services/flash-transfer/set-status';
import { ApplyUpload } from '@snowluma/protocol/oidb-services/flash-transfer/apply-upload';
import { PrepareUpload } from '@snowluma/protocol/oidb-services/flash-transfer/prepare-upload';
import { SendFlashMsg } from '@snowluma/protocol/oidb-services/flash-transfer/send-flash';
import { FileChunkSource } from '@snowluma/protocol/highway';
import {
    computeHashes,
    inlineBase64Payload,
    FLASH_TRANSFER_MAX_BYTES,
    FLASH_TRANSFER_INLINE_MAX_BYTES,
} from '@snowluma/protocol/highway/utils';
import { stageSourceToDisk } from '@snowluma/protocol/highway/stage';
import { hashFlashFileStreaming } from '@snowluma/protocol/highway/hash-file';
import { computeSha1StateV } from '@snowluma/protocol/highway/sha1-stream';
import { protobuf_encode, protobuf_decode } from '@snowluma/proton';
import type {
    FlashSliceUploadBody,
    FlashSliceUploadResp,
    FlashFileId,
} from '@snowluma/proto-defs/oidb-actions/flash-transfer';
import { execFile } from 'node:child_process';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';

const FLASH_SLICE_SIZE = 1024 * 1024;
let flashSliceSeq = 1;

const FLASH_IMAGE_EXT = new Set([
    'jpg',
    'jpeg',
    'png',
    'gif',
    'bmp',
    'webp',
    'heic',
    'avif',
    'tiff',
    'tif',
    'ico',
    'dib',
    'heif',
]);
const FLASH_AUDIO_EXT = new Set(['mp3', 'wav', 'aac', 'flac']);
const FLASH_VIDEO_EXT = new Set([
    'mp4',
    'avi',
    'mkv',
    'mov',
    '3gp',
    'mpeg',
    'rmvb',
    'rm',
    'wmv',
    'flv',
    'asf',
    'webm',
    'mpg',
    'vob',
    'm4v',
    'f4v',
]);
const FLASH_ARCHIVE_EXT = new Set(['zip', 'rar', 'tar', 'bz2', 'xz', 'tgz', 'gz', '7z']);
const FLASH_MODEL_EXT = new Set(['pt', 'pth', 'onnx', 'model', 'mlmodel']);

/** 0x93cf f3 粗类：压缩包走 2/6，其余按媒体类 7。 */
function flashApplyTypeCode(ext: string): number {
    if (ext === 'zip') {
        return 6;
    }

    if (FLASH_ARCHIVE_EXT.has(ext)) {
        return 2;
    }

    return 7;
}

/**
 * 0x93d0 / 0x12a9 格式码。与 QQ 客户端按扩展名判定的图标类型一致：
 * 图片 26、音频 1、视频 2、文档 3、压缩包 4、未知 11。
 */
function flashFormatCode(ext: string): number {
    if (FLASH_IMAGE_EXT.has(ext)) {
        return 26;
    }

    if (FLASH_AUDIO_EXT.has(ext)) {
        return 1;
    }

    if (FLASH_VIDEO_EXT.has(ext)) {
        return 2;
    }

    if (ext === 'doc' || ext === 'docx') {
        return 3;
    }

    if (FLASH_ARCHIVE_EXT.has(ext)) {
        return 4;
    }

    if (ext === 'apk') {
        return 5;
    }

    if (ext === 'xls' || ext === 'xlsx') {
        return 6;
    }

    if (ext === 'ppt' || ext === 'pptx') {
        return 7;
    }

    if (ext === 'html' || ext === 'htm') {
        return 8;
    }

    if (ext === 'pdf') {
        return 9;
    }

    if (ext === 'txt') {
        return 10;
    }

    if (ext === 'psd') {
        return 12;
    }

    if (FLASH_MODEL_EXT.has(ext)) {
        return 15;
    }

    if (ext === 'ttf' || ext === 'otf') {
        return 16;
    }

    if (ext === 'ipa') {
        return 17;
    }

    if (ext === 'dmg') {
        return 23;
    }

    if (ext === 'pkg') {
        return 24;
    }

    if (ext === 'key') {
        return 18;
    }

    if (ext === 'note') {
        return 19;
    }

    if (ext === 'numbers') {
        return 20;
    }

    if (ext === 'pages') {
        return 21;
    }

    if (ext === 'sketch') {
        return 22;
    }

    if (ext === 'exe') {
        return 27;
    }

    return 11;
}

/** After create returns, 0x93d4 can still omit the main-file fileId for a
 *  few seconds (#364). Re-query on this schedule (first lookup is immediate). */
const FLASH_FILE_ID_RETRY_DELAYS_MS = [1000, 2000, 4000, 4000] as const;

/** Fail cleanly if the staged file changed since the streaming hash pass. */
async function assertUnchanged(
    filePath: string,
    baseline: { size: number; mtimeMs: number },
): Promise<void> {
    const now = await fsp.stat(filePath);

    if (now.size !== baseline.size || now.mtimeMs !== baseline.mtimeMs) {
        throw new Error('file source changed during send (mutated between hashing and upload)');
    }
}

function flashStageMaxBytes(source: string): number {
    return inlineBase64Payload(source) !== null
        ? FLASH_TRANSFER_INLINE_MAX_BYTES
        : FLASH_TRANSFER_MAX_BYTES;
}

interface StagedFlashItem {
    filePath: string;
    fileSize: number;
    fileName: string;
    fileUuid: string;
    fileIndex: number;
    formatCode: number;
    guardStat: { size: number; mtimeMs: number };
    cleanup(): Promise<void>;
}

/** One create_flash_task source: a path/URL, or a path plus a display name. */
export type FlashTaskFileInput = string | { file: string; name?: string };

function flashFileDisplayName(override: string | undefined, fallback: string): string {
    const cleaned = (override ?? '').replace(/[/\\]/g, '_').trim();
    return cleaned || fallback;
}

function normalizeFlashTaskInputs(
    files: FlashTaskFileInput | FlashTaskFileInput[],
): { file: string; name?: string }[] {
    const list = Array.isArray(files) ? files : [files];
    return list.map((item) => (typeof item === 'string' ? { file: item } : item));
}

/** 闪传文件信息（业务层，从 FlashFileEntry 转换）。 */
export interface FlashFileInfo {
    filesetUuid: string;
    fileName: string;
    origName: string;
    fileSize: number;
    /** 上传/分享链接 qfile.qq.com/q/<code>。 */
    shareUrl: string;
    fileId: string;
    /** 下载链接 multimedia.qfile.qq.com/download?...&rkey=... */
    downloadUrl: string;
}

function entryToInfo(e: FlashFileEntry): FlashFileInfo {
    return {
        filesetUuid: e.filesetUuid ?? '',
        fileName: e.fileName ?? '',
        origName: e.origName ?? '',
        fileSize: Number(e.fileSize ?? 0),
        shareUrl: e.uploadUrlWrap?.uploadUrl ?? '',
        fileId: e.fileIdWrap?.fileId ?? '',
        downloadUrl: e.fileIdWrap?.download?.downloadUrl ?? '',
    };
}

const QFILE_SHARE_ORIGIN = 'https://qfile.qq.com';
const QFILE_SHARE_PAGE_MAX_BYTES = 2 * 1024 * 1024;
const QFILE_SHARE_TIMEOUT_MS = 20_000;

function officialQfileShareUrl(input: string): string {
    const value = input.trim();

    if (!value) {
        throw new Error('get_fileset_id: share code is empty');
    }

    let code = value;

    if (/^[a-z][a-z\d+.-]*:/i.test(value) || value.startsWith('//')) {
        let parsed: URL;

        try {
            parsed = new URL(value);
        } catch (error) {
            throw new Error('get_fileset_id: expected an official QQ share URL', { cause: error });
        }

        if (
            parsed.protocol !== 'https:' ||
            parsed.hostname !== 'qfile.qq.com' ||
            parsed.port !== '' ||
            parsed.username !== '' ||
            parsed.password !== ''
        ) {
            throw new Error('get_fileset_id: expected an official QQ share URL');
        }

        const match = /^\/q\/([^/]+)\/?$/.exec(parsed.pathname);

        if (!match) {
            throw new Error('get_fileset_id: expected an official QQ share URL');
        }

        try {
            code = decodeURIComponent(match[1]);
        } catch (error) {
            throw new Error('get_fileset_id: expected an official QQ share URL', { cause: error });
        }
    }

    const hasForbiddenCharacter = Array.from(code).some((char) => {
        const codePoint = char.codePointAt(0) ?? 0;
        return codePoint <= 0x20 || codePoint === 0x7f || '/\\?#'.includes(char);
    });

    if (code.length > 256 || hasForbiddenCharacter) {
        throw new Error('get_fileset_id: invalid share code');
    }

    return `${QFILE_SHARE_ORIGIN}/q/${encodeURIComponent(code)}`;
}

async function rejectShareResponse(response: Response, error: Error): Promise<never> {
    try {
        await response.body?.cancel(error);
    } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], error.message);
    }

    throw error;
}

async function readSharePage(response: Response): Promise<string> {
    const declaredLength = response.headers.get('content-length');

    if (declaredLength !== null) {
        if (!/^\d+$/.test(declaredLength)) {
            await rejectShareResponse(
                response,
                new Error('get_fileset_id: invalid response length'),
            );
        }

        if (Number(declaredLength) > QFILE_SHARE_PAGE_MAX_BYTES) {
            await rejectShareResponse(response, new Error('get_fileset_id: share page too large'));
        }
    }

    if (!response.body) {
        throw new Error('get_fileset_id: share page response has no body');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    let html = '';

    try {
        while (true) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            if (!value) {
                continue;
            }

            total += value.byteLength;

            if (total > QFILE_SHARE_PAGE_MAX_BYTES) {
                const error = new Error('get_fileset_id: share page too large');

                try {
                    await reader.cancel(error);
                } catch (cleanupError) {
                    throw new AggregateError([error, cleanupError], error.message);
                }

                throw error;
            }

            html += decoder.decode(value, { stream: true });
        }

        html += decoder.decode();
        return html;
    } finally {
        reader.releaseLock();
    }
}

const REAL_THUMB_PY_SCRIPT = [
    'import sys, io, json, base64',
    'from PIL import Image, ImageOps',
    'src_path, thumb_type = sys.argv[1], sys.argv[2]',
    'im = ImageOps.exif_transpose(Image.open(src_path))',
    "if thumb_type == 'jpg':",
    "    if im.mode in ('RGBA', 'LA') or (im.mode == 'P' and 'transparency' in im.info):",
    "        rgba = im.convert('RGBA')",
    "        bg = Image.new('RGB', rgba.size, (255, 255, 255))",
    '        bg.paste(rgba, mask=rgba.split()[3])',
    '        im = bg',
    '    else:',
    "        im = im.convert('RGB')",
    'else:',
    "    if im.mode not in ('RGB', 'RGBA'):",
    "        im = im.convert('RGBA' if 'A' in im.mode else 'RGB')",
    'im.thumbnail((512, 512))',
    'w, h = im.size',
    'if w < 16 or h < 16:',
    '    s = max(16 / max(w, 1), 16 / max(h, 1))',
    '    im = im.resize((max(16, int(round(w * s))), max(16, int(round(h * s)))))',
    '    w, h = im.size',
    'buf = io.BytesIO()',
    "if thumb_type == 'jpg':",
    "    im.save(buf, format='JPEG', quality=82)",
    'else:',
    "    im.save(buf, format='PNG')",
    "print(json.dumps({'w': w, 'h': h, 'b64': base64.b64encode(buf.getvalue()).decode('ascii')}))",
].join('\n');

interface GeneratedThumb {
    bytes: Buffer;
    width: number;
    height: number;
}

function parsePngDimensions(buf: Buffer): { width: number; height: number } | null {
    if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) {
        return null;
    }

    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width >= 16 && height >= 16 ? { width, height } : null;
}

function parseJpegDimensions(buf: Buffer): { width: number; height: number } | null {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
        return null;
    }

    let i = 2;

    while (i + 3 < buf.length) {
        if (buf[i] !== 0xff) {
            break;
        }

        const marker = buf[i + 1]!;
        i += 2;

        if (marker === 0xd8 || marker === 0xd9) {
            continue;
        }

        if (i + 2 > buf.length) {
            break;
        }

        const segLen = buf.readUInt16BE(i);

        if (
            (marker >= 0xc0 && marker <= 0xc3) ||
            (marker >= 0xc5 && marker <= 0xc7) ||
            (marker >= 0xc9 && marker <= 0xcb) ||
            (marker >= 0xcd && marker <= 0xcf)
        ) {
            if (i + 7 <= buf.length) {
                const height = buf.readUInt16BE(i + 3);
                const width = buf.readUInt16BE(i + 5);
                return width >= 16 && height >= 16 ? { width, height } : null;
            }

            break;
        }

        i += segLen;
    }

    return null;
}

function runExecFile(
    cmd: string,
    args: string[],
    encoding: 'utf8' | 'buffer',
): Promise<string | Buffer> {
    return new Promise((resolve, reject) => {
        execFile(
            cmd,
            args,
            {
                timeout: 15_000,
                maxBuffer: 16 * 1024 * 1024,
                windowsHide: true,
                encoding,
                env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
            },
            (err, stdout) => {
                if (err) {
                    reject(err);
                    return;
                }

                resolve(stdout);
            },
        );
    });
}

async function generateThumbWithFfmpeg(
    filePath: string,
    thumbType: 'png' | 'jpg',
): Promise<GeneratedThumb | null> {
    const codec = thumbType === 'jpg' ? 'mjpeg' : 'png';
    const raw = await runExecFile(
        'ffmpeg',
        [
            '-v',
            'error',
            '-y',
            '-i',
            filePath,
            '-frames:v',
            '1',
            '-vf',
            'scale=min(512\\,iw):-2',
            '-f',
            'image2pipe',
            '-vcodec',
            codec,
            '-',
        ],
        'buffer',
    );
    const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const dims = thumbType === 'jpg' ? parseJpegDimensions(bytes) : parsePngDimensions(bytes);

    if (!dims) {
        return null;
    }

    return { bytes, width: dims.width, height: dims.height };
}

/** 从真实图片或视频生成缩略图（≤512 px）；非媒体文件或缺少可选工具时返回 null，不伪造纯色图。 */
async function generateRealThumb(
    filePath: string | undefined,
    formatCode: number,
    thumbType: 'png' | 'jpg',
): Promise<GeneratedThumb | null> {
    if (!filePath || (formatCode !== 26 && formatCode !== 2)) {
        return null;
    }

    if (formatCode === 26) {
        const candidates =
            process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];

        for (const py of candidates) {
            try {
                const out = await runExecFile(
                    py,
                    ['-c', REAL_THUMB_PY_SCRIPT, filePath, thumbType],
                    'utf8',
                );
                const parsed = JSON.parse(String(out).trim()) as {
                    w?: number;
                    h?: number;
                    b64?: string;
                };

                if (parsed.b64 && parsed.w && parsed.h) {
                    return {
                        bytes: Buffer.from(parsed.b64, 'base64'),
                        width: parsed.w,
                        height: parsed.h,
                    };
                }
            } catch {
                // 尝试下一个 Python 可执行文件或回退 ffmpeg
            }
        }
    }

    try {
        return await generateThumbWithFfmpeg(filePath, thumbType);
    } catch {
        return null;
    }
}

export class FlashTransferApi {
    constructor(private readonly ctx: BridgeContext) {}

    /** 获取文件集信息（get_fileset_info）。 */
    async getFilesetInfo(filesetUuid: string): Promise<FlashFileInfo[]> {
        const entries = await GetFilesetDetail.invoke(this.ctx, { filesetUuid });
        return entries.map(entryToInfo);
    }

    /** 获取闪传文件列表（get_flash_file_list）。同 getFilesetInfo，返回文件数组。 */
    async getFlashFileList(filesetUuid: string): Promise<FlashFileInfo[]> {
        return this.getFilesetInfo(filesetUuid);
    }

    /**
     * 拿指定文件的下载直链 + 元信息。0x93d4 返回 fileset 内所有文件（f3 repeated，
     * 多文件时每条 f6=序号、f14=主文件 fileId），按 fileIndex 选中后走 0x12a9 sub=200
     * 拿主文件直链。0x93d3/0x93d4 的 downloadUrl 字段是缩略图（appid=14903/14902），
     * 主文件必须走 0x12a9 sub=200。
     *
     * create 刚返回时 f14 可能还是空的（#364）。fileId 空则按
     * FLASH_FILE_ID_RETRY_DELAYS_MS 再问 0x93d4；已经有 fileId 后 0x12a9 只打一枪。
     */
    private async getFileDownload(
        filesetUuid: string,
        fileIndex: number = 1,
    ): Promise<{ url: string; fileName: string; fileSize: number } | null> {
        for (let attempt = 0; ; attempt++) {
            const metas = await GetDownloadUrl.invoke(this.ctx, { filesetUuid });
            const meta = metas.find((m) => m.fileIndex === fileIndex);

            if (meta?.fileId) {
                const url = await GetFlashDownload.invoke(this.ctx, {
                    filesetUuid: meta.filesetUuid,
                    fileUuid: meta.fileUuid,
                    fileId: meta.fileId,
                    fileName: meta.fileName,
                });

                if (!url) {
                    return null;
                }

                return { url, fileName: meta.fileName, fileSize: meta.fileSize };
            }

            const delay = FLASH_FILE_ID_RETRY_DELAYS_MS[attempt];

            if (delay === undefined) {
                return null;
            }

            await new Promise<void>((resolve) => setTimeout(resolve, delay));
        }
    }

    /**
     * 获取闪传文件下载链接（get_flash_file_url）。主文件直链走 0x12a9 sub=200
     * （0x93d3 的 downloadUrl 是缩略图 appid=14903，非主文件）。多文件 fileset 用
     * fileIndex 指定第几个文件（默认 1）。找不到文件或拿不到直链时抛错。
     */
    async getFlashFileUrl(filesetUuid: string, fileIndex: number = 1): Promise<string> {
        const dl = await this.getFileDownload(filesetUuid, fileIndex);

        if (!dl || !dl.url) {
            throw new Error('get_flash_file_url: no download url available');
        }

        return dl.url;
    }

    /**
     * 解析闪传文件下载直链（download_fileset）。返回指定文件的下载 URL + 文件名/大小，
     * 不下载文件内容（由调用方拉）。多文件 fileset 用 fileIndex 指定第几个文件（默认 1）。
     */
    async downloadFileset(
        filesetUuid: string,
        opts?: { fileName?: string; fileIndex?: number },
    ): Promise<{ url: string; fileName: string; fileSize: number }> {
        const dl = await this.getFileDownload(filesetUuid, opts?.fileIndex ?? 1);

        if (!dl || !dl.url) {
            throw new Error('download_fileset: no download url available');
        }

        return dl;
    }

    /** 获取分享链接（get_share_link）= qfile.qq.com/q/<code>。 */
    async getShareLink(filesetUuid: string): Promise<string> {
        const entries = await GetFilesetDetail.invoke(this.ctx, { filesetUuid });
        return entries.find((e) => e.uploadUrlWrap?.uploadUrl)?.uploadUrlWrap?.uploadUrl ?? '';
    }

    /** 列出当前账号的所有 fileset（OneBot 标准未定义，QQ 面板有此入口）。 */
    async listFilesets(): Promise<FlashFileInfo[]> {
        const entries = await ListFilesets.invoke(this.ctx, {});
        return entries.map(entryToInfo);
    }

    /** 删除闪传文件（delete_flash_file）。 */
    async deleteFlashFile(filesetUuid: string): Promise<void> {
        await DeleteFlashFile.invoke(this.ctx, { filesetUuid });
    }

    /** 重命名闪传文件（rename_flash_file）。 */
    async renameFlashFile(filesetUuid: string, newName: string): Promise<void> {
        await RenameFlashFile.invoke(this.ctx, { filesetUuid, newName });
    }

    /**
     * 发送闪传文件（send_flash_msg，0x93d7）。私聊：user_id→uid；群聊：group_id 直接用。
     * 0x93d7 响应无 message_id（分享 fileset，非传统消息），OneBot 层 message_id 由 action 返回 0。
     */
    async sendFlashMsg(
        filesetUuid: string,
        target: { userId?: number; groupId?: number },
    ): Promise<void> {
        if (target.groupId) {
            await SendFlashMsg.invoke(this.ctx, { groupId: target.groupId, filesetUuid });
            return;
        }

        const userId = target.userId;

        if (!userId) {
            throw new Error('send_flash_msg: user_id or group_id is required');
        }

        const targetUid = await this.ctx.identity.resolveUid(userId);
        await SendFlashMsg.invoke(this.ctx, { targetUid, filesetUuid });
    }

    /**
     * 从分享码/链接获取 fileset_id（get_fileset_id）。code→UUID 不走 OIDB，QQ 客户端
     * 走 trpc HTTP API；分享页 qfile.qq.com/q/<code> 的 HTML 内嵌了 fileset_id（trpc
     * 接口数据），直接 GET + 正则提取即可，无需复刻带签名的 trpc 调用。
     */
    async getFilesetIdByCode(shareCode: string): Promise<string> {
        const url = officialQfileShareUrl(shareCode);
        let resp: Response;

        try {
            resp = await fetch(url, {
                redirect: 'manual',
                signal: AbortSignal.timeout(QFILE_SHARE_TIMEOUT_MS),
            });
        } catch (error) {
            if (
                error instanceof Error &&
                (error.name === 'AbortError' || error.name === 'TimeoutError')
            ) {
                throw new Error('get_fileset_id: share page request timed out', { cause: error });
            }

            throw error;
        }

        if (resp.status >= 300 && resp.status < 400) {
            await rejectShareResponse(
                resp,
                new Error('get_fileset_id: share page redirect is not allowed'),
            );
        }

        if (!resp.ok) {
            await rejectShareResponse(resp, new Error(`get_fileset_id: HTTP ${resp.status}`));
        }

        const html = await readSharePage(resp);
        // 网页里 fileset_id 以 JSON 嵌入（引号可能被转义为 \"），正则兼容两种形态。
        const m =
            /fileset_id\\?"\s*:\s*\\?"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(
                html,
            );

        if (!m) {
            throw new Error('get_fileset_id: fileset_id not found in share page');
        }

        return m[1];
    }

    // ─────────────── 文件上传 ───────────────

    /**
     * 文件扩展名 → 闪传类型码。typeCode 用于 0x93cf f3（卡片粗类：压缩包/媒体）；
     * formatCode 用于 0x93d0 commit f7 与 0x12a9 filesetWrap.f7，决定对端图标
     * （png=26，mp4=2，zip=4，未知=11）。
     */
    private static fileTypeCode(fileName: string): { typeCode: number; formatCode: number } {
        const ext = fileName.toLowerCase().match(/\.([^.]+)$/)?.[1] ?? '';
        return { typeCode: flashApplyTypeCode(ext), formatCode: flashFormatCode(ext) };
    }

    /** 构造 sub=103 的 fileId（客户端生成的 protobuf，base64url 编码）。
     *  f2=SHA1, f3=filesize, f4=appid, f5=微秒时间戳, f6="prod",
     *  f10=TTL(1209600), f11=16B 会话ID, f15=3B, f16="gz"。
     *  f11/f15 随机生成，服务端不校验。
     *  appid 决定 fileId 落在哪个槽位：主文件用 14901（0x93d4 f14.f1），
     *  png 缩略图用 14903、jpg 缩略图用 14902（f13.f1）。主文件必须用 14901，
     *  否则 fileId 不会被服务端采纳进 f14，对端无法拿到主文件下载入口。 */
    private static buildFileId(sha1: Uint8Array, fileSize: number, appid: number = 14901): string {
        const fileId: FlashFileId = {
            sha1: new Uint8Array(sha1),
            fileSize,
            appid,
            timestamp: BigInt(Date.now()) * 1000n, // 微秒时间戳
            env: 'prod',
            ttl: 1209600,
            sessionId: randomBytes(16),
            field15: randomBytes(3),
            region: 'gz',
        };
        return Buffer.from(protobuf_encode<FlashFileId>(fileId)).toString('base64url');
    }

    /**
     * 创建闪传任务（create_flash_task）。所有文件统一走 sub=100/103+sliceupload，
     * 不走小文件 PUT——QQ 客户端即使几百 KB 的文件也走 sliceupload。只有 sliceupload
     * 路径会上报主文件 sha1/size，服务端据此把 fileset 标记为完成（对端可下载）；
     * PUT 路径不上报 sha1，fileset 会卡在"上传中"无法被下载。
     *
     * 多文件：0x93d0 的 f4 是 repeated，一个 commit 请求同时携带 fileset 内所有文件
     * 条目，每条 f6=文件序号（1,2,3...）。commit 在上传前只发一次，之后 complete →
     * 逐个 prepare/apply/sliceupload。prepare/apply 的 filesetWrap.f4 必须与 commit
     * 的 f6 一致，否则文件不计入 fileset。ApplyFileset 的 fileName 是 fileset 显示名
     * （卡片标题）：有 name 用 name，否则单文件用首文件名、多文件用「<首文件名>等N个文件」。
     * fileSize 用总和——服务端据此判定 fileset 为多文件。各文件在 commit 里用
     * 条目上的 name（若有），否则用路径 basename。
     *
     * 源文件经 stageSourceToDisk 落到本地路径后流式哈希 / 分片读取，不再经
     * loadBinarySource 整文件进内存。本地与 HTTP 上限与群文件相同（4 GiB）；
     * 内联 base64 仍按 1 GiB 封顶，因为 stage 解码时会占用等量 RAM。
     */
    async createFlashTask(
        files: FlashTaskFileInput | FlashTaskFileInput[],
        name?: string,
        _thumbPath?: string,
    ): Promise<{ filesetId: string }> {
        const fileList = normalizeFlashTaskInputs(files);

        if (fileList.length === 0) {
            throw new Error('create_flash_task: files is empty');
        }

        const uploader = {
            uin: this.ctx.identity.uin,
            nickname: this.ctx.identity.nickname,
            // Resolve our own uid rather than ship an empty one — a blank uploader
            // uid drops the fileset if this runs before warmup populated selfUid.
            uid: await resolveSelfUid(this.ctx),
        };
        const items: StagedFlashItem[] = [];

        try {
            for (let i = 0; i < fileList.length; i++) {
                const source = fileList[i]!.file;

                if (!source) {
                    throw new Error('create_flash_task: files is empty');
                }

                const staged = await stageSourceToDisk(source, flashStageMaxBytes(source));
                const fileName = flashFileDisplayName(fileList[i]!.name, staged.fileName);
                const { formatCode } = FlashTransferApi.fileTypeCode(fileName);
                items.push({
                    filePath: staged.filePath,
                    fileSize: staged.fileSize,
                    fileName,
                    fileUuid: randomUUID(),
                    fileIndex: i + 1,
                    formatCode,
                    guardStat: await fsp.stat(staged.filePath),
                    cleanup: () => staged.cleanup(),
                });

                if (staged.fileSize === 0) {
                    throw new Error('create_flash_task: file is empty');
                }
            }

            // 申请 fileset。fileName 是卡片/面板上的 fileset 标题；各文件真实名走 commit。
            // 未指定 name 时，多文件用「<首文件名>等N个文件」、fileSize 用总和、fileCount 用文件数，
            // 服务端据此判定 fileset 为多文件，commit 的后续 entry 才会被计入。
            const first = items[0];
            const isMulti = items.length > 1;
            const filesetName =
                name?.trim() ||
                (isMulti ? `${first.fileName}等${items.length}个文件` : first.fileName);
            const totalSize = items.reduce((s, it) => s + it.fileSize, 0);
            const apply = await ApplyFileset.invoke(this.ctx, {
                fileName: filesetName,
                origName: filesetName,
                fileCount: items.length,
                fileSize: totalSize,
                typeCode: FLASH_UPLOAD_SCENE_AIO_FILE_SELECTOR,
                uploader,
            });
            const filesetUuid = apply.filesetUuid;

            if (!filesetUuid) {
                throw new Error('apply fileset failed: missing uuid');
            }

            // 一次性 commit 所有文件元数据（f4 repeated，每条 f6=序号）
            const commitEntries = items.map((it) => ({
                fileUuid: it.fileUuid,
                fileName: it.fileName,
                origName: it.fileName,
                fileSize: it.fileSize,
                formatCode: it.formatCode,
                fileIndex: it.fileIndex,
            }));
            await CommitFile.invoke(this.ctx, { filesetUuid, entries: commitEntries });
            await CompleteFileset.invoke(this.ctx, { filesetUuid });
            // 先上传文件集封面（14903 PNG），确保对端收到消息卡片时已有封面
            const coverItem = items.find((it) => it.formatCode === 26 || it.formatCode === 2);

            if (_thumbPath || coverItem) {
                await this.uploadThumbnail(
                    filesetUuid,
                    (coverItem ?? items[0]).fileUuid,
                    'png',
                    items.length + 1,
                    _thumbPath ? 26 : coverItem!.formatCode,
                    _thumbPath || coverItem!.filePath,
                );
            }

            // 两阶段上传：先全部 prepare+apply 注册服务端 fileId，再全部 sliceupload 落盘。
            const prepared: {
                it: StagedFlashItem;
                rkey: string;
                sha1StateV: Uint8Array[];
                sliceCount: number;
                fileRef: Uint8Array | null;
            }[] = [];

            for (const it of items) {
                const p = await this.prepareAndApply(filesetUuid, it);

                if (p) {
                    prepared.push({ it, ...p });
                }
            }

            for (const p of prepared) {
                await assertUnchanged(p.it.filePath, p.it.guardStat);
                await this.sliceuploadFile(
                    p.it.filePath,
                    p.it.fileSize,
                    p.rkey,
                    p.sha1StateV,
                    p.sliceCount,
                    p.it.fileName,
                    p.fileRef,
                );
            }

            // 逐个媒体文件上传真实预览图（14902 JPEG，序号接在封面之后）
            for (let i = 0; i < items.length; i++) {
                const it = items[i]!;

                if (it.formatCode === 26 || it.formatCode === 2) {
                    await this.uploadThumbnail(
                        filesetUuid,
                        it.fileUuid,
                        'jpg',
                        items.length + 2 + i,
                        it.formatCode,
                        it.filePath,
                    );
                }
            }

            await SetFilesetStatus.invoke(this.ctx, { filesetUuid });
            return { filesetId: filesetUuid };
        } finally {
            await Promise.all(items.map((it) => it.cleanup()));
        }
    }

    /**
     * 阶段1：流式哈希 + prepare（拿 rkey + 服务端 fileId/storeId/uploadTime/ttl）+ apply（返回规范化 fileRef）。
     * 秒传时 prepare 不回 rkey，仍必须 apply，否则 fileset 会一直停在等待上传；
     * 返回 null 只表示调用方跳过 sliceupload。
     */
    private async prepareAndApply(
        filesetUuid: string,
        it: StagedFlashItem,
    ): Promise<{
        rkey: string;
        sha1StateV: Uint8Array[];
        sliceCount: number;
        fileRef: Uint8Array | null;
    } | null> {
        const hashes = await hashFlashFileStreaming(it.filePath);
        await assertUnchanged(it.filePath, it.guardStat);

        const prep = await PrepareUpload.invoke(this.ctx, {
            filesetUuid,
            fileUuid: it.fileUuid,
            fileName: it.fileName,
            fileSize: it.fileSize,
            sha1: hashes.sha1Hex,
            fileIndex: it.fileIndex,
            formatCode: it.formatCode,
        });
        const fileId = prep.fileId || FlashTransferApi.buildFileId(hashes.sha1, it.fileSize);
        const fileRef = await ApplyUpload.invoke(this.ctx, {
            filesetUuid,
            fileUuid: it.fileUuid,
            fileId,
            fileName: it.fileName,
            fileSize: it.fileSize,
            md5: hashes.md5Hex,
            sha1: hashes.sha1Hex,
            fileIndex: it.fileIndex,
            formatCode: it.formatCode,
            storeId: prep.storeId ?? undefined,
            uploadTime: prep.uploadTime ?? undefined,
            ttl: prep.ttl ?? undefined,
        });

        if (prep.rkey === null) {
            return null;
        }

        return {
            rkey: prep.rkey,
            sha1StateV: hashes.sha1StateV,
            sliceCount: hashes.sliceCount,
            fileRef,
        };
    }

    /**
     * 阶段2：从磁盘按 1 MiB 切片 POST sliceupload（所有文件 prepare+apply 完成后调用）。
     */
    private async sliceuploadFile(
        filePath: string,
        fileSize: number,
        rkey: string,
        sha1StateV: Uint8Array[],
        sliceCount: number,
        fileName: string,
        fileRef: Uint8Array | null = null,
    ): Promise<void> {
        const src = await FileChunkSource.open(filePath, fileSize);

        try {
            for (let i = 0; i < sliceCount; i++) {
                const start = i * FLASH_SLICE_SIZE;
                const chunkLen = Math.min(FLASH_SLICE_SIZE, fileSize - start);
                const chunk = await src.read(start, chunkLen);
                const chunkSha1 = new Uint8Array(
                    createHash('sha1').update(Buffer.from(chunk)).digest(),
                );
                const body: FlashSliceUploadBody = {
                    field1: 0,
                    appid: 14901,
                    field3: flashSliceSeq++,
                    payload: {
                        field1: {},
                        rkey,
                        start,
                        end: start + chunkLen - 1,
                        sha1: chunkSha1,
                        sha1StateV: { state: sha1StateV.map((s) => new Uint8Array(s)) },
                        chunk: new Uint8Array(chunk),
                        field100: 5,
                        ...(fileRef ? { fileRef } : {}),
                    },
                };
                const bodyBytes = protobuf_encode<FlashSliceUploadBody>(body);
                await this.postSliceupload(bodyBytes, `${fileName} slice ${i}`);
            }
        } finally {
            await src.close();
        }
    }

    /**
     * POST sliceupload 并校验响应。服务端即使 HTTP 200 也可能在业务体里返回错误，
     * 所以必须解析 f5(status)，非 "success" 视为失败。label 用于错误信息定位切片来源。
     */
    private async postSliceupload(bodyBytes: Uint8Array, label: string): Promise<void> {
        const resp = await fetch('https://multimedia.qfile.qq.com/sliceupload', {
            method: 'POST',
            body: bodyBytes,
            headers: {
                Accept: '*/*',
                Connection: 'Keep-Alive',
                'User-Agent': 'Mozilla/5.0 (compatible; MSIE 10.0; Windows NT 6.2)',
                Pragma: 'no-cache',
                'Cache-Control': 'no-cache',
                'Content-Length': String(bodyBytes.length),
                'X-Retried-Times': '1',
            },
        });

        if (!resp.ok) {
            const errBody = await resp.text().catch(() => '');
            throw new Error(`${label} failed: HTTP ${resp.status} ${errBody.slice(0, 300)}`);
        }

        const respBuf = new Uint8Array(await resp.arrayBuffer());
        const sliceResp = protobuf_decode<FlashSliceUploadResp>(respBuf);

        if (sliceResp.status !== 'success') {
            throw new Error(`${label} failed: ${sliceResp.status || 'no status in response'}`);
        }
    }

    /**
     * 上传真实封面（png, appid=14903）或单文件预览（jpg, appid=14902）。
     * 使用服务端在 PrepareUpload 响应里签发的 fileId/storeId/uploadTime/ttl，
     * 并在 sliceupload 时原样回传 ApplyUpload 响应 f12.f1 的 fileRef。
     * 非媒体文件或无法生成真实缩略图时直接跳过，不上传纯色占位图。
     */
    private async uploadThumbnail(
        filesetUuid: string,
        mainFileUuid: string,
        thumbType: 'png' | 'jpg',
        fileIndex: number,
        sourceFormatCode: number = 26,
        sourceFilePath?: string,
    ): Promise<void> {
        const real = await generateRealThumb(sourceFilePath, sourceFormatCode, thumbType);

        if (!real) {
            return;
        }

        const { width, height, bytes: thumbBytes } = real;
        const appid = thumbType === 'png' ? 14903 : 14902; // png=14903, jpg=14902
        const fileUuid = thumbType === 'png' ? randomUUID() : mainFileUuid; // png 独立，jpg 挂主文件
        const hashes = computeHashes(new Uint8Array(thumbBytes));
        const fileName =
            thumbType === 'png' ? `${randomUUID().slice(0, 8)}_one.png` : `${hashes.md5Hex}.jpg`;
        const fileSize = thumbBytes.length;
        const thumbFormatCode = thumbType === 'png' ? 26 : sourceFormatCode;
        const prep = await PrepareUpload.invoke(this.ctx, {
            filesetUuid,
            fileUuid,
            fileName,
            fileSize,
            sha1: hashes.sha1Hex,
            fileIndex,
            formatCode: thumbFormatCode,
            thumbType,
            width,
            height,
        });
        const fileId = prep.fileId || FlashTransferApi.buildFileId(hashes.sha1, fileSize, appid);
        const fileRef = await ApplyUpload.invoke(this.ctx, {
            filesetUuid,
            fileUuid,
            fileId,
            fileName,
            fileSize,
            md5: hashes.md5Hex,
            sha1: hashes.sha1Hex,
            fileIndex,
            formatCode: thumbFormatCode,
            thumbType,
            width,
            height,
            storeId: prep.storeId ?? undefined,
            uploadTime: prep.uploadTime ?? undefined,
            ttl: prep.ttl ?? undefined,
        });

        if (prep.rkey === null) {
            return;
        }

        // sliceupload（缩略图小，1 片，Sha1StateV=[标准 SHA1]）
        const sha1StateV = computeSha1StateV(new Uint8Array(thumbBytes), 1, fileSize);
        const body: FlashSliceUploadBody = {
            field1: 0,
            appid,
            field3: flashSliceSeq++,
            payload: {
                field1: {},
                rkey: prep.rkey,
                start: 0,
                end: fileSize - 1,
                sha1: new Uint8Array(hashes.sha1),
                sha1StateV: { state: sha1StateV.map((s) => new Uint8Array(s)) },
                chunk: new Uint8Array(thumbBytes),
                field100: 5,
                ...(fileRef ? { fileRef } : {}),
            },
        };
        const bodyBytes = protobuf_encode<FlashSliceUploadBody>(body);
        await this.postSliceupload(bodyBytes, 'thumbnail sliceupload');
    }
}
