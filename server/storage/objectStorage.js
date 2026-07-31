import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

import { DATA_DIR } from '../platformStore.js';

const normalizeKey = (value) => {
    const key = String(value || '').replaceAll('\\', '/').replace(/^\/+/, '');
    if (!key || key.split('/').some((part) => !part || part === '.' || part === '..')) {
        throw new Error('Invalid private object key');
    }
    return key;
};

const extensionFor = (fileName, mimeType) => {
    const extension = path.extname(fileName || '').toLowerCase().replace(/[^.a-z0-9]/g, '');
    if (extension) return extension;
    if (mimeType === 'video/mp4') return '.mp4';
    if (mimeType === 'video/webm') return '.webm';
    if (mimeType === 'audio/wav') return '.wav';
    if (mimeType === 'image/jpeg') return '.jpg';
    if (mimeType === 'image/png') return '.png';
    return '.bin';
};

export const buildDeterministicObjectKey = ({
    kind,
    assetId,
    stage = null,
    stageVersion = null,
    sha256 = null,
    fileName = null,
    mimeType = null,
}) => {
    const extension = extensionFor(fileName, mimeType);
    if (stage && stageVersion) {
        if (!sha256) throw new Error('Derived object keys require sha256');
        return normalizeKey(`derived/${assetId}/${stage}/v${stageVersion}/${kind}-${sha256}${extension}`);
    }
    return normalizeKey(`${kind}/${assetId}${extension}`);
};

const hashFile = async (filePath) => {
    const hash = crypto.createHash('sha256');
    let size = 0;
    for await (const chunk of fs.createReadStream(filePath)) {
        hash.update(chunk);
        size += chunk.length;
    }
    return { sha256: hash.digest('hex'), sizeBytes: size };
};

class LocalPrivateObjectStorage {
    constructor(
        root = process.env.SNITCH_PRIVATE_OBJECT_DIR || path.join(DATA_DIR, 'private-objects'),
        legacyRoot = path.join(DATA_DIR, 'assets'),
    ) {
        this.provider = 'local-private';
        this.bucket = null;
        this.root = path.resolve(root);
        // PostgreSQL backfills retained legacy object_key values while their
        // bytes remained under data/assets. New writes stay in private-objects;
        // this second root is a read-only compatibility seam for those already
        // authorized, migrated assets.
        this.legacyRoot = legacyRoot ? path.resolve(legacyRoot) : null;
    }

    resolveFrom(root, key) {
        const absolute = path.resolve(root, normalizeKey(key));
        if (!absolute.startsWith(`${root}${path.sep}`)) throw new Error('Invalid private object path');
        return absolute;
    }

    resolve(key) {
        return this.resolveFrom(this.root, key);
    }

    resolveLegacy(key) {
        return this.legacyRoot ? this.resolveFrom(this.legacyRoot, key) : null;
    }

    async putFile({ key, sourcePath, contentType }) {
        const objectKey = normalizeKey(key);
        const destination = this.resolve(objectKey);
        const digest = await hashFile(sourcePath);
        await fsp.mkdir(path.dirname(destination), { recursive: true });
        await fsp.copyFile(sourcePath, destination, fs.constants.COPYFILE_EXCL).catch(async (error) => {
            if (error.code !== 'EEXIST') throw error;
            const existing = await hashFile(destination);
            if (existing.sha256 !== digest.sha256 || existing.sizeBytes !== digest.sizeBytes) {
                throw new Error(`Private object key collision: ${objectKey}`);
            }
        });
        return { ...digest, key: objectKey, contentType, provider: this.provider, bucket: this.bucket };
    }

    async putBuffer({ key, buffer, contentType }) {
        const objectKey = normalizeKey(key);
        const destination = this.resolve(objectKey);
        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
        await fsp.mkdir(path.dirname(destination), { recursive: true });
        await fsp.writeFile(destination, buffer, { flag: 'wx' }).catch(async (error) => {
            if (error.code !== 'EEXIST') throw error;
            const existing = await hashFile(destination);
            if (existing.sha256 !== sha256 || existing.sizeBytes !== buffer.length) {
                throw new Error(`Private object key collision: ${objectKey}`);
            }
        });
        return { sha256, sizeBytes: buffer.length, key: objectKey, contentType, provider: this.provider, bucket: this.bucket };
    }

    async head(key) {
        let stats = await fsp.stat(this.resolve(key)).catch(() => null);
        if (!stats?.isFile()) {
            const legacyPath = this.resolveLegacy(key);
            stats = legacyPath ? await fsp.stat(legacyPath).catch(() => null) : null;
        }
        return stats?.isFile() ? { sizeBytes: stats.size } : null;
    }

    async materialize(key) {
        let filePath = this.resolve(key);
        let stats = await fsp.stat(filePath).catch(() => null);
        if (!stats?.isFile()) {
            filePath = this.resolveLegacy(key);
            stats = filePath ? await fsp.stat(filePath).catch(() => null) : null;
        }
        if (!stats?.isFile() || !filePath) throw new Error('Private object not found');
        return { filePath, cleanup: async () => {} };
    }
}

const hmac = (key, value, encoding) => crypto.createHmac('sha256', key).update(value).digest(encoding);
const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex');
const awsDate = (date) => date.toISOString().replace(/[:-]|\.\d{3}/g, '');
const encodePath = (value) => value.split('/').map(encodeURIComponent).join('/');

class S3CompatibleObjectStorage {
    constructor(env = process.env) {
        this.provider = 's3';
        this.bucket = env.S3_BUCKET;
        this.region = env.S3_REGION || 'auto';
        this.endpoint = String(env.S3_ENDPOINT || '').replace(/\/$/, '');
        this.accessKeyId = env.S3_ACCESS_KEY_ID;
        this.secretAccessKey = env.S3_SECRET_ACCESS_KEY;
        this.sessionToken = env.S3_SESSION_TOKEN || null;
        if (!this.bucket || !this.endpoint || !this.accessKeyId || !this.secretAccessKey) {
            throw new Error('S3 object storage requires S3_BUCKET, S3_ENDPOINT, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY');
        }
    }

    signedRequest({ method, key, payloadHash, contentType = null, contentLength = null, body = null }) {
        const objectKey = normalizeKey(key);
        const date = new Date();
        const amzDate = awsDate(date);
        const dateStamp = amzDate.slice(0, 8);
        const endpoint = new URL(this.endpoint);
        const canonicalUri = `/${encodeURIComponent(this.bucket)}/${encodePath(objectKey)}`;
        const headers = {
            host: endpoint.host,
            'x-amz-content-sha256': payloadHash,
            'x-amz-date': amzDate,
        };
        if (contentType) headers['content-type'] = contentType;
        if (contentLength != null) headers['content-length'] = String(contentLength);
        if (this.sessionToken) headers['x-amz-security-token'] = this.sessionToken;
        const signedHeaderNames = Object.keys(headers).sort();
        const canonicalHeaders = signedHeaderNames.map((name) => `${name}:${headers[name].trim()}\n`).join('');
        const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, signedHeaderNames.join(';'), payloadHash].join('\n');
        const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
        const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
        const dateKey = hmac(`AWS4${this.secretAccessKey}`, dateStamp);
        const regionKey = hmac(dateKey, this.region);
        const serviceKey = hmac(regionKey, 's3');
        const signingKey = hmac(serviceKey, 'aws4_request');
        const signature = hmac(signingKey, stringToSign, 'hex');
        headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, SignedHeaders=${signedHeaderNames.join(';')}, Signature=${signature}`;
        return fetch(`${endpoint.origin}${canonicalUri}`, {
            method,
            headers,
            body,
            signal: AbortSignal.timeout(Number(process.env.OBJECT_STORAGE_TIMEOUT_MS || 30000)),
            ...(body ? { duplex: 'half' } : {}),
        });
    }

    async putFile({ key, sourcePath, contentType }) {
        const digest = await hashFile(sourcePath);
        const response = await this.signedRequest({
            method: 'PUT', key, payloadHash: digest.sha256, contentType,
            contentLength: digest.sizeBytes, body: fs.createReadStream(sourcePath),
        });
        if (!response.ok) throw new Error(`S3 PUT failed (${response.status})`);
        return { ...digest, key: normalizeKey(key), contentType, provider: this.provider, bucket: this.bucket };
    }

    async putBuffer({ key, buffer, contentType }) {
        const sha256 = sha256Hex(buffer);
        const response = await this.signedRequest({
            method: 'PUT', key, payloadHash: sha256, contentType,
            contentLength: buffer.length, body: buffer,
        });
        if (!response.ok) throw new Error(`S3 PUT failed (${response.status})`);
        return { sha256, sizeBytes: buffer.length, key: normalizeKey(key), contentType, provider: this.provider, bucket: this.bucket };
    }

    async head(key) {
        const response = await this.signedRequest({ method: 'HEAD', key, payloadHash: sha256Hex('') });
        if (response.status === 404) return null;
        if (!response.ok) throw new Error(`S3 HEAD failed (${response.status})`);
        return { sizeBytes: Number(response.headers.get('content-length') || 0) };
    }

    async materialize(key) {
        const response = await this.signedRequest({ method: 'GET', key, payloadHash: sha256Hex('') });
        if (!response.ok || !response.body) throw new Error(`S3 GET failed (${response.status})`);
        const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'snitch-object-'));
        const filePath = path.join(tempDir, 'object.bin');
        await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(filePath, { flags: 'wx' }));
        return { filePath, cleanup: () => fsp.rm(tempDir, { recursive: true, force: true }) };
    }
}

let storage = null;
export const getObjectStorage = () => {
    if (storage) return storage;
    const driver = String(process.env.OBJECT_STORAGE_DRIVER || 'local').toLowerCase();
    storage = driver === 's3' ? new S3CompatibleObjectStorage() : new LocalPrivateObjectStorage();
    return storage;
};

export const resetObjectStorageForTests = () => { storage = null; };
export const objectStorageInternals = { LocalPrivateObjectStorage, S3CompatibleObjectStorage, hashFile, normalizeKey };
