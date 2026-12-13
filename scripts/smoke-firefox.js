#!/usr/bin/env node
// Firefox smoke test:
//
//   node scripts/smoke-firefox.js /path/to/firefox <extension dir or .zip> [--no-csp]
//
// Starts headless Firefox with a temporary profile, installs the extension as a
// temporary add-on through WebDriver BiDi, and loads a localhost page whose
// Content-Security-Policy forbids inline scripts. The page's first script asks
// for the location immediately and posts the result back. Firefox's location
// provider is pinned to REAL below, so the test passes only if the page
// receives a protected (different) location.
//
// For an unpacked build it then checks that the demo and options pages render,
// and the Firefox page action workaround in browser.js: the icon is shown on
// the page that used geolocation, stays shown after history.pushState, and is
// hidden after a reload in which the page does not use geolocation.
//
// --no-csp serves the page without the policy (a control run).
//
// No dependencies: uses Node's built-in http server and WebSocket (Node 22+).
//
'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const REAL = { lat: 46.948, lng: 7.4474, accuracy: 20 };
const UUID = '0b6c3f6e-6d4a-4f39-9a51-6c1f0f4d2a77';	// fixed moz-extension:// host for this test
const TIMEOUT = 60000;

const [firefox, extension, ...flags] = process.argv.slice(2);
const csp = !flags.includes('--no-csp');
if(!firefox || !extension || flags.some(f => f != '--no-csp')) {
	console.error('usage: node scripts/smoke-firefox.js /path/to/firefox <extension dir or .zip> [--no-csp]');
	process.exit(2);
}

const isArchive = /\.(zip|xpi)$/.test(extension);
const addonId = isArchive ? null :
	JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8')).browser_specific_settings.gecko.id;

const PREFS = {
	...(addonId ? { 'extensions.webextensions.uuids': JSON.stringify({ [addonId]: UUID }) } : {}),
	// geolocation: always allowed, without a prompt, from a fixed "real" position
	'permissions.default.geo': 1,
	'geo.prompt.testing': true,
	'geo.prompt.testing.allow': true,
	'geo.provider.testing': true,
	'geo.provider.use_corelocation': false,
	'geo.provider.use_geoclue': false,
	'geo.provider.use_gpsd': false,
	'geo.provider.ms-windows-location': false,
	'geo.provider.network.timeToWaitBeforeSending': 0,
	'geo.provider.network.url': 'data:application/json,' + JSON.stringify({ location: { lat: REAL.lat, lng: REAL.lng }, accuracy: REAL.accuracy }),
	// quiet, offline-friendly profile
	'browser.shell.checkDefaultBrowser': false,
	'browser.startup.homepage_override.mstone': 'ignore',
	'browser.aboutwelcome.enabled': false,
	'datareporting.policy.dataSubmissionEnabled': false,
	'toolkit.telemetry.reportingpolicy.firstRun': false,
	'app.update.disabledForTesting': true,
	'extensions.update.enabled': false,
};

function startServer() {
	let resolveResult;
	const result = new Promise(resolve => resolveResult = resolve);
	const server = http.createServer((req, res) => {
		if(req.method === 'POST' && req.url === '/result') {
			let body = '';
			req.on('data', chunk => body += chunk);
			req.on('end', () => { res.end('ok'); resolveResult(JSON.parse(body)); });
			return;
		}
		if(req.url === '/page.js') {
			res.writeHead(200, { 'Content-Type': 'text/javascript' });
			// runs as early as the page allows, like a tracking script would
			res.end(`
				function report(data) { fetch('/result', { method: 'POST', body: JSON.stringify(data) }); }
				// only on the tab's first load, so that a reload does not use geolocation
				if(!sessionStorage.getItem('located')) {
					sessionStorage.setItem('located', '1');
					navigator.geolocation.getCurrentPosition(
						p => report({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
						e => report({ error: e.code + ' ' + e.message }),
						{ timeout: 30000 });
				}
			`);
			return;
		}
		if(req.url === '/') {
			res.writeHead(200, Object.assign({ 'Content-Type': 'text/html' },
				csp ? { 'Content-Security-Policy': "script-src 'self'; connect-src 'self'" } : {}));
			res.end('<!DOCTYPE html><title>CSP geolocation test</title><script src="/page.js"></script><p>test</p>');
			return;
		}
		res.writeHead(404).end();
	});
	return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, result, port: server.address().port })));
}

function withTimeout(promise, what) {
	let timer;
	return Promise.race([
		promise,
		new Promise((_, reject) => timer = setTimeout(() => reject(new Error('Timed out waiting for ' + what)), TIMEOUT)),
	]).finally(() => clearTimeout(timer));
}

function bidi(url) {
	const ws = new WebSocket(url);
	let nextId = 1;
	const pending = new Map();
	ws.addEventListener('message', event => {
		const msg = JSON.parse(event.data);
		const p = msg.id != null && pending.get(msg.id);
		if(!p) return;
		pending.delete(msg.id);
		if(msg.type === 'error') p.reject(new Error(`${msg.error}: ${msg.message}`));
		else p.resolve(msg.result);
	});
	const opened = new Promise((resolve, reject) => {
		ws.addEventListener('open', resolve, { once: true });
		ws.addEventListener('error', () => reject(new Error('BiDi connection failed')), { once: true });
	});
	return {
		opened,
		send(method, params = {}) {
			const id = nextId++;
			ws.send(JSON.stringify({ id, method, params }));
			return withTimeout(new Promise((resolve, reject) => pending.set(id, { resolve, reject })), method);
		},
		close() { ws.close(); },
	};
}

async function evaluate(client, context, expression) {
	const res = await client.send('script.evaluate', { expression, target: { context }, awaitPromise: true });
	if(res.type === 'exception') throw new Error('evaluation failed: ' + JSON.stringify(res.exceptionDetails.text || res.exceptionDetails));
	return res.result.value;
}

async function waitFor(fn, what) {
	const deadline = Date.now() + TIMEOUT;
	let last;
	while(Date.now() < deadline) {
		if(last = await fn()) return last;
		await new Promise(resolve => setTimeout(resolve, 250));
	}
	throw new Error('Timed out waiting for ' + what);
}

async function extensionContext(client, page) {
	const prefix = `moz-extension://${UUID}/${page}`;
	return waitFor(async () => {
		const { contexts } = await client.send('browsingContext.getTree', { maxDepth: 0 });
		const ctx = contexts.find(c => c.url.startsWith(prefix));
		return ctx && ctx.context;
	}, page);
}

// Extension pages cannot be opened through WebDriver BiDi navigation, so this
// uses the demo page that the extension opens on install. Firefox does not
// report extension pages' console output over BiDi, so the checks are
// functional (the pages' scripts must have rendered their content), plus
// error listeners installed before the options panel is initialized.
async function checkExtensionPages(client, pageContext, port) {
	const demo = await extensionContext(client, 'demo.html');
	await waitFor(() => evaluate(client, demo, `document.readyState === 'complete' &&
		!!document.querySelector('#demoMap.gm-map .gm-tiles') && !!document.querySelector('#demoMap .map-offline-note')`),
		'the demo page map');

	await evaluate(client, demo, `browser.runtime.openOptionsPage().then(() => true)`);
	const options = await extensionContext(client, 'options.html');
	await waitFor(() => evaluate(client, options, `document.readyState === 'complete'`), 'the options page');
	await evaluate(client, options, `
		window.__smokeErrors = [];
		addEventListener('error', e => __smokeErrors.push(String(e.message)));
		addEventListener('unhandledrejection', e => __smokeErrors.push(String(e.reason)));
		location.hash = 'fixedPos';
		true`);
	await waitFor(() => evaluate(client, options, `document.getElementById('fixedLatitude').value === '-4.448784' &&
		!!document.querySelector('#fixedPosMap .map-offline-note')`), 'the options fixed location panel');

	const iconShown = `browser.tabs.query({ url: 'http://127.0.0.1/*' })
		.then(tabs => tabs.length == 1 && browser.pageAction.isShown({ tabId: tabs[0].id }))`;
	await waitFor(() => evaluate(client, options, iconShown), 'the page action to be shown on the geolocation page');

	// Firefox hides the page action on history.pushState although the page is the same
	await evaluate(client, pageContext, `history.pushState({}, '', '/pushed'); true`);
	await new Promise(resolve => setTimeout(resolve, 1500));
	await waitFor(() => evaluate(client, options, iconShown), 'the page action to remain shown after history.pushState');

	// Firefox does not hide the page action on reload by itself
	await client.send('browsingContext.reload', { context: pageContext, wait: 'complete' });
	await waitFor(async () => !(await evaluate(client, options, iconShown)), 'the page action to be hidden after a reload');

	assert.deepEqual(await evaluate(client, options, `JSON.stringify(__smokeErrors)`), '[]', 'the options page threw errors');
}

async function main() {
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'location-guard-firefox-'));
	fs.writeFileSync(path.join(profile, 'user.js'),
		Object.entries(PREFS).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n') + '\n');

	const { server, result, port } = await startServer();
	const proc = spawn(firefox, ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port', '0', 'about:blank'],
		{
			stdio: ['ignore', 'pipe', 'pipe'],
			// lets WebDriver BiDi script extension (moz-extension://) pages; this
			// only affects the temporary test browser
			env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
		});
	let output = '';
	let client;
	try {
		const wsUrl = await withTimeout(new Promise((resolve, reject) => {
			const onData = data => {
				output += data;
				const m = /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(output);
				if(m) resolve(m[1].replace(/\/$/, '') + '/session');
			};
			proc.stdout.on('data', onData);
			proc.stderr.on('data', onData);
			proc.on('exit', code => reject(new Error(`Firefox exited with code ${code}. Output:\n${output.slice(-2000)}`)));
		}), 'Firefox to start');

		client = bidi(wsUrl);
		await client.opened;
		await client.send('session.new', { capabilities: {} });

		const { extension: id } = await client.send('webExtension.install', {
			extensionData: { type: isArchive ? 'archivePath' : 'path', path: path.resolve(extension) },
		});

		const { context } = await client.send('browsingContext.create', { type: 'tab' });
		await client.send('browsingContext.navigate', { context, url: `http://127.0.0.1:${port}/`, wait: 'none' });

		const position = await withTimeout(result, 'the page to report a position');
		assert.ok(!position.error, 'geolocation failed: ' + position.error);
		const moved = Math.hypot(position.lat - REAL.lat, position.lng - REAL.lng);
		assert.ok(moved > 1e-6,
			`page received the real location (${position.lat}, ${position.lng}): the extension did not protect it`);

		let summary = `Firefox smoke passed: add-on ${id}; ${csp ? 'CSP ' : ''}page got ${position.lat.toFixed(6)}, ${position.lng.toFixed(6)}` +
			` (accuracy ${position.accuracy}) instead of the real ${REAL.lat}, ${REAL.lng}`;
		if(addonId) {
			await checkExtensionPages(client, context, port);
			summary += '; demo map and options fixed location panel rendered; page action shown after the geolocation call, kept after pushState and hidden after a reload';
		}
		console.log(summary + '.');
	} finally {
		if(client) client.close();
		proc.kill();
		server.close();
		await new Promise(resolve => proc.exitCode !== null ? resolve() : proc.once('exit', resolve));
		fs.rmSync(profile, { recursive: true, force: true });
	}
}

main().catch(err => {
	console.error(err.message || err);
	process.exit(1);
});
