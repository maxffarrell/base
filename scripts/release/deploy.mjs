import { pathToFileURL } from 'node:url';

export function payload(env) {
	let url;
	try {
		url = new URL(env.DEPLOY_HOOK_URL);
	} catch {
		throw new Error('Invalid hook');
	}
	if (url.protocol !== 'https:' || !url.hostname || url.username || url.password)
		throw new Error('Invalid hook');
	if (!/^sha256:[a-f0-9]{64}$/.test(env.IMAGE_DIGEST || '')) throw new Error('Invalid digest');
	if (!env.IMAGE_REPOSITORY || !env.RELEASE_VERSION) throw new Error('Missing image or version');
	return [
		url,
		JSON.stringify({
			image: `${env.IMAGE_REPOSITORY}@${env.IMAGE_DIGEST}`,
			version: env.RELEASE_VERSION
		})
	];
}

export async function deploy(env, request = fetch) {
	const [url, body] = payload(env);
	const response = await request(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body,
		redirect: 'manual',
		signal: AbortSignal.timeout(30000)
	});
	if (!response.ok) throw new Error('Deployment hook failed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	deploy(process.env).catch(() => {
		// Hook URLs may contain credentials; do not print errors or response bodies.
		console.error('Deployment hook failed; verify protected environment configuration');
		process.exitCode = 1;
	});
}
