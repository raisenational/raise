// Uploads the built website to S3 after `serverless deploy`.
//
// Replaces the serverless-s3-sync plugin, which (like its forks) relies on AWS SDK v2
// APIs that osls v4 removed. It uses the same `custom.s3Sync` config format, for the
// subset of options we use:
//   custom.s3Sync: [{bucketName, localDir, params: [{'glob': {CacheControl: '...'}}]}]
//
// For each bucket it uploads new or changed files (setting Content-Type and any matching
// params), and deletes objects that no longer exist locally. Files that haven't changed are
// skipped, so changes to params only apply to files whose content changes too.
//
// It also empties the buckets before `serverless remove`, as CloudFormation can't delete
// buckets with objects in them.

const {createHash} = require('node:crypto');
const {readFile, readdir} = require('node:fs/promises');
const path = require('node:path');
const {
	S3Client, ListObjectsV2Command, PutObjectCommand, DeleteObjectsCommand,
} = require('@aws-sdk/client-s3');
const {minimatch} = require('minimatch');

const UPLOAD_CONCURRENCY = 16;

const listLocalFiles = async (dir) => {
	const entries = await readdir(dir, {recursive: true, withFileTypes: true});
	return entries
		.filter((e) => e.isFile())
		.map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'));
};

const listRemoteObjects = async (s3, bucket) => {
	const etags = new Map();
	let ContinuationToken;
	do {
		// eslint-disable-next-line no-await-in-loop
		const res = await s3.send(new ListObjectsV2Command({Bucket: bucket, ContinuationToken}));
		for (const obj of res.Contents ?? []) {
			etags.set(obj.Key, obj.ETag?.replaceAll('"', ''));
		}

		ContinuationToken = res.NextContinuationToken;
	} while (ContinuationToken);

	return etags;
};

const deleteObjects = async (s3, bucket, keys) => {
	for (let i = 0; i < keys.length; i += 1000) {
		// eslint-disable-next-line no-await-in-loop
		const res = await s3.send(new DeleteObjectsCommand({
			Bucket: bucket,
			Delete: {Objects: keys.slice(i, i + 1000).map((Key) => ({Key}))},
		}));
		// S3 reports failures to delete individual objects in a successful response
		if (res.Errors?.length) {
			throw new Error(`s3-sync: ${bucket}: failed to delete ${res.Errors.length} objects, including ${res.Errors[0].Key}: ${res.Errors[0].Message}`);
		}
	}
};

const runWithConcurrency = async (items, limit, fn) => {
	const queue = [...items];
	await Promise.all(Array.from({length: Math.min(limit, queue.length)}, async () => {
		while (queue.length > 0) {
			// eslint-disable-next-line no-await-in-loop
			await fn(queue.shift());
		}
	}));
};

class S3SyncPlugin {
	constructor(serverless, _options, {log}) {
		this.serverless = serverless;
		this.log = log;
		this.hooks = {
			'after:deploy:deploy': async () => this.sync(),
			'before:remove:remove': async () => this.empty(),
		};
	}

	get configs() {
		return this.serverless.service.custom?.s3Sync ?? [];
	}

	async createS3Client() {
		const provider = this.serverless.getProvider('aws');

		// --stage changes which stack is used, but the bucket names come from the built env, so
		// without this we could change another stage's buckets
		const builtStage = this.serverless.service.provider.stage;
		if (provider.getStage() !== builtStage) {
			throw new Error(`s3-sync: the stage is ${provider.getStage()}, but src/env/env.ts is for ${builtStage}`);
		}

		return new S3Client(await provider.getAwsSdkV3Config());
	}

	async empty() {
		const s3 = await this.createS3Client();

		for (const {bucketName} of this.configs) {
			try {
				// eslint-disable-next-line no-await-in-loop
				const keys = [...(await listRemoteObjects(s3, bucketName)).keys()];
				// eslint-disable-next-line no-await-in-loop
				await deleteObjects(s3, bucketName, keys);
				this.log.notice(`s3-sync: ${bucketName}: emptied, deleted ${keys.length}`);
			} catch (err) {
				// For example, if an earlier remove deleted the bucket but then failed
				if (err.name !== 'NoSuchBucket') {
					throw err;
				}

				this.log.notice(`s3-sync: ${bucketName}: doesn't exist, so nothing to empty`);
			}
		}
	}

	async sync() {
		const s3 = await this.createS3Client();
		const {default: mime} = await import('mime');

		for (const {bucketName, localDir, params = []} of this.configs) {
			const dir = path.resolve(this.serverless.serviceDir, localDir);
			// eslint-disable-next-line no-await-in-loop
			const [localFiles, remote] = await Promise.all([listLocalFiles(dir), listRemoteObjects(s3, bucketName)]);

			if (localFiles.length === 0) {
				throw new Error(`s3-sync: ${dir} is empty, so refusing to delete everything in ${bucketName}`);
			}

			let uploaded = 0;
			// eslint-disable-next-line no-await-in-loop
			await runWithConcurrency(localFiles, UPLOAD_CONCURRENCY, async (key) => {
				const body = await readFile(path.join(dir, key));
				const md5 = createHash('md5').update(body).digest('hex');
				if (remote.get(key) === md5) {
					return;
				}

				const extraParams = Object.assign({}, ...params.flatMap((p) => Object.entries(p))
					.filter(([glob]) => minimatch(key, glob, {dot: true}))
					.map(([, value]) => value));
				await s3.send(new PutObjectCommand({
					Bucket: bucketName,
					Key: key,
					Body: body,
					ContentType: mime.getType(key) ?? 'application/octet-stream',
					...extraParams,
				}));
				uploaded++;
			});

			const localSet = new Set(localFiles);
			const toDelete = [...remote.keys()].filter((key) => !localSet.has(key));
			// eslint-disable-next-line no-await-in-loop
			await deleteObjects(s3, bucketName, toDelete);

			this.log.notice(`s3-sync: ${bucketName}: uploaded ${uploaded}, unchanged ${localFiles.length - uploaded}, deleted ${toDelete.length}`);
		}
	}
}

module.exports = S3SyncPlugin;
