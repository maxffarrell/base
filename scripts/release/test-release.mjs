import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	mkdtempSync,
	mkdirSync,
	copyFileSync,
	cpSync,
	writeFileSync,
	readFileSync,
	readdirSync,
	rmSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deploy, payload } from './deploy.mjs';

const source = resolve(fileURLToPath(new URL('../..', import.meta.url)));
function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), 'base-release-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, 'scripts/release'), { recursive: true });
	copyFileSync(join(source, 'scripts/release/plan.mjs'), join(root, 'scripts/release/plan.mjs'));
	const git = (...args) =>
		execFileSync(
			'git',
			['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
			{ cwd: root, encoding: 'utf8' }
		).trim();
	const commit = (version) => {
		writeFileSync(join(root, 'package.json'), JSON.stringify({ version, private: true }));
		git('add', '.');
		git('commit', '-qm', `Version ${version}`);
	};
	git('init', '-q');
	commit('0.0.1');
	const before = git('rev-parse', 'HEAD');
	const plan = (eventName = 'push', event = { before }, succeeds = true) => {
		const eventFile = join(root, 'event.json'),
			output = join(root, 'output');
		writeFileSync(eventFile, JSON.stringify(event));
		writeFileSync(output, '');
		const result = spawnSync('node', ['scripts/release/plan.mjs'], {
			cwd: root,
			env: {
				...process.env,
				GITHUB_REF: 'refs/heads/main',
				GITHUB_EVENT_NAME: eventName,
				GITHUB_EVENT_PATH: eventFile,
				GITHUB_OUTPUT: output
			},
			encoding: 'utf8'
		});
		assert.equal(result.status === 0, succeeds, result.stderr);
		return Object.fromEntries(
			readFileSync(output, 'utf8')
				.trim()
				.split('\n')
				.filter(Boolean)
				.map((line) => {
					const i = line.indexOf('=');
					return [line.slice(0, i), line.slice(i + 1)];
				})
		);
	};
	return { git, commit, plan };
}
test('release planning safeguards', (t) => {
	{
		const f = fixture(t);
		f.commit('0.0.2');
		assert.equal(f.plan('pull_request').release, 'false');
	}
	{
		const f = fixture(t);
		assert.equal(f.plan().release, 'false');
		assert.equal(f.plan('push', { before: '0'.repeat(40) }).release, 'false');
	}
	{
		const f = fixture(t);
		f.commit('0.0.2');
		const p = f.plan();
		assert.equal(p.release, 'true');
		assert.equal(p.version, '0.0.2');
		assert.equal(p.commit, f.git('rev-parse', 'HEAD'));
	}
	for (const version of ['0.0.0', '0.0.2-rc.1', '1.02.3', 'not-semver']) {
		const f = fixture(t);
		f.commit(version);
		f.plan('push', undefined, false);
	}
	{
		const f = fixture(t);
		f.git('tag', 'v0.0.2');
		f.commit('0.0.2');
		f.plan('push', undefined, false);
	}
	{
		const f = fixture(t);
		const event = { inputs: { release_ref: 'v0.0.1' } };
		f.plan('workflow_dispatch', event, false);
		f.git('tag', 'v0.0.1');
		assert.equal(f.plan('workflow_dispatch', event).release, 'true');
		f.plan('workflow_dispatch', { inputs: { release_ref: 'main' } }, false);
	}
});
test('deployment validates hook, digest and refuses redirects', async () => {
	const env = {
		DEPLOY_HOOK_URL: 'https://deploy.example.invalid/hook',
		IMAGE_REPOSITORY: 'ghcr.io/maxffarrell/base',
		IMAGE_DIGEST: `sha256:${'a'.repeat(64)}`,
		RELEASE_VERSION: '0.0.2'
	};
	assert.equal(JSON.parse(payload(env)[1]).image, `${env.IMAGE_REPOSITORY}@${env.IMAGE_DIGEST}`);
	for (const url of ['', 'http://example.invalid', 'https://user@example.invalid'])
		assert.throws(() => payload({ ...env, DEPLOY_HOOK_URL: url }));
	assert.throws(() => payload({ ...env, IMAGE_DIGEST: 'latest' }));
	await assert.rejects(
		deploy(env, async (_url, options) => {
			assert.equal(options.redirect, 'manual');
			return { ok: false, status: 302 };
		})
	);
});
test('version command preserves workspace SDK', { timeout: 240000 }, (t) => {
	const root = mkdtempSync(join(tmpdir(), 'base-version-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const name of [
		'package.json',
		'pnpm-lock.yaml',
		'pnpm-workspace.yaml',
		'.npmrc',
		'CHANGELOG.md'
	])
		copyFileSync(join(source, name), join(root, name));
	for (const name of ['packages', '.changeset', 'scripts/release', 'patches'])
		cpSync(join(source, name), join(root, name), {
			recursive: true,
			filter: (path) => !path.includes('node_modules')
		});
	copyFileSync(join(source, 'scripts/check-node.mjs'), join(root, 'scripts/check-node.mjs'));
	for (const name of readdirSync(join(root, '.changeset')))
		if (name.endsWith('.md') && name !== 'README.md') rmSync(join(root, '.changeset', name));
	const sdk = join(root, 'packages/integration-sdk/package.json'),
		before = readFileSync(sdk, 'utf8');
	const version = JSON.parse(readFileSync(join(root, 'package.json')))
		.version.split('.')
		.map(Number);
	writeFileSync(
		join(root, '.changeset/test-version.md'),
		'---\n"base": patch\n---\n\nTest-only patch.\n'
	);
	for (const args of [['release:version'], ['install', '--frozen-lockfile', '--ignore-scripts']]) {
		const p = spawnSync('pnpm', args, { cwd: root, encoding: 'utf8', timeout: 180000 });
		assert.equal(p.status, 0, p.stdout + p.stderr);
	}
	const after = JSON.parse(readFileSync(join(root, 'package.json')));
	assert.equal(after.version, `${version[0]}.${version[1]}.${version[2] + 1}`);
	assert.equal(after.dependencies['@base/integration-sdk'], 'workspace:*');
	assert.equal(readFileSync(sdk, 'utf8'), before);
	assert.ok(readFileSync(join(root, 'CHANGELOG.md'), 'utf8').includes(after.version));
});
