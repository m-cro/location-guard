#!/usr/bin/env node
// Firefox smoke test:
//
//   node scripts/smoke-firefox.js /path/to/firefox <extension dir or .zip> [--no-csp]
//
// Starts headless Firefox with a temporary profile, installs the extension as a
// temporary add-on through WebDriver BiDi, and loads a localhost page whose
// Content-Security-Policy forbids inline scripts. The page's first script asks
// for the location immediately and posts the result back, and does the same
// through known bypasses: the native method on Geolocation.prototype, and the
// geolocation of a new about:blank frame. Another tab asks through a new
// window (window.open) before it loads. Firefox's location provider is
// pinned to REAL below, so the test passes only if every request receives a
// protected (different) location.
//
// It also withdraws the add-on's access to websites, and checks that the
// options page is opened (or switched) to the warning, whose button asks for
// access.
//
// For an unpacked build the default level is set to "real" and only the test
// site to "medium" first, so a frame that applied the wrong site's level would
// also receive REAL.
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
	// window.open without a click, for the new window check
	'dom.disable_open_during_load': false,
	// unload the background event page after 2s idle (instead of 30s), so that
	// the site access check below must wake it up
	'extensions.background.idle.timeout': 2,
};

// the ways page.js asks for the location
const REQUESTS = ['page', 'prototype', 'blank frame'];

function startServer() {
	let resolveResult;
	const result = new Promise(resolve => resolveResult = resolve);
	const results = {};
	const extra = {};		// results of other requests (see waitForResult)
	const server = http.createServer((req, res) => {
		if(req.method === 'POST' && req.url === '/result') {
			let body = '';
			req.on('data', chunk => body += chunk);
			req.on('end', () => {
				res.end('ok');
				const data = JSON.parse(body);
				(REQUESTS.includes(data.request) ? results : extra)[data.request] = data;
				if(REQUESTS.every(r => results[r])) resolveResult(results);
			});
			return;
		}
		if(req.url === '/page.js') {
			res.writeHead(200, { 'Content-Type': 'text/javascript' });
			// runs as early as the page allows, like a tracking script would
			res.end(`
				function locate(request, geolocation, getCurrentPosition) {
					function report(data) {
						data.request = request;
						fetch('/result', { method: 'POST', body: JSON.stringify(data) });
					}
					getCurrentPosition.call(geolocation,
						p => report({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
						e => report({ error: e.code + ' ' + e.message }),
						{ timeout: 30000 });
				}
				// only on the tab's first load, so that a reload does not use geolocation
				if(!sessionStorage.getItem('located')) {
					sessionStorage.setItem('located', '1');
					const geo = navigator.geolocation;
					locate('page', geo, geo.getCurrentPosition);
					locate('prototype', geo, Geolocation.prototype.getCurrentPosition);
					const frame = document.createElement('iframe');
					document.documentElement.appendChild(frame);
					const frameGeo = frame.contentWindow.navigator.geolocation;
					locate('blank frame', frameGeo, frameGeo.getCurrentPosition);
				}
			`);
			return;
		}
		if(req.url === '/window.js') {
			res.writeHead(200, { 'Content-Type': 'text/javascript' });
			// the new window's document is still the initial about:blank one
			res.end(`
				const win = window.open('/blank');
				win.navigator.geolocation.getCurrentPosition(
					p => report({ lat: p.coords.latitude, lng: p.coords.longitude }),
					e => report({ error: e.code + ' ' + e.message }),
					{ timeout: 5000 });
				function report(data) {
					data.request = 'new window';
					fetch('/result', { method: 'POST', body: JSON.stringify(data) });
				}
			`);
			return;
		}
		if(req.url === '/window') {
			res.writeHead(200, Object.assign({ 'Content-Type': 'text/html' },
				csp ? { 'Content-Security-Policy': "script-src 'self'; connect-src 'self'" } : {}));
			res.end('<!DOCTYPE html><title>new window geolocation test</title><script src="/window.js"></script>');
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
	return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, result, extra, port: server.address().port })));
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

	await checkSiteAccessWarning(client, demo, options);
}

// Withdraws the access to websites (like the user can in about:addons) in two
// steps: with no options page open and the background unloaded, the
// background must wake up and open one with the warning; with one open on another panel, it must switch to the warning.
// Then checks that the warning's button asks for access.
async function checkSiteAccessWarning(client, demo, oldOptions) {
	const optionsPages = async () => (await client.send('browsingContext.getTree', { maxDepth: 0 }))
		.contexts.filter(c => c.url.startsWith(`moz-extension://${UUID}/options.html`));
	// the options panel is the default one, without a #hash
	const warningShown = `['', '#options'].includes(location.hash) && !document.getElementById('siteAccessWarning').hidden`;

	await client.send('browsingContext.close', { context: oldOptions });
	await waitFor(() => evaluate(client, demo, `browser.extension.getBackgroundPage() === null`), 'the background page to unload');
	await waitFor(async () => (await optionsPages()).length == 0, 'the options page to close');
	// the content scripts' <all_urls> also covers http(s), so it goes too
	assert.equal(await evaluate(client, demo, `browser.permissions.remove({ origins: ['<all_urls>', 'http://*/*'] })`),
		true, 'site access could not be removed');
	const options = await extensionContext(client, 'options.html');
	await waitFor(() => evaluate(client, options, `document.readyState == 'complete' && ${warningShown}`),
		'the options page opened by the background to show the missing site access');
	await evaluate(client, options, `
		window.__smokeErrors = [];
		addEventListener('error', e => __smokeErrors.push(String(e.message)));
		addEventListener('unhandledrejection', e => __smokeErrors.push(String(e.reason)));
		location.hash = 'levels';
		true`);

	assert.equal(await evaluate(client, demo, `browser.permissions.remove({ origins: ['https://*/*'] })`), true);
	await waitFor(() => evaluate(client, options, warningShown), 'the open options page to switch to the warning');
	assert.equal((await optionsPages()).length, 1, 'the background must not open a second options page');

	// Firefox grants permissions.request() only to real user input, which BiDi
	// cannot send to extension pages. So this checks that the button calls it
	// during the click itself (not after an await), and that the page handles
	// the refusal.
	const requested = await evaluate(client, options, `(() => {
		const request = browser.permissions.request;
		const calls = [];
		browser.permissions.request = function(perms) { calls.push(perms); return request.call(this, perms); };
		document.getElementById('grantSiteAccess').click();
		return JSON.stringify(calls);
	})()`);
	assert.equal(requested, JSON.stringify([{ origins: ['http://*/*', 'https://*/*'] }]), 'the button must request site access during the click');
	await new Promise(resolve => setTimeout(resolve, 500));
	assert.equal(await evaluate(client, options, `document.getElementById('siteAccessWarning').hidden`), false);
	assert.deepEqual(await evaluate(client, options, `JSON.stringify(__smokeErrors)`), '[]', 'the options page threw errors');
}

async function main() {
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'location-guard-firefox-'));
	fs.writeFileSync(path.join(profile, 'user.js'),
		Object.entries(PREFS).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n') + '\n');

	const { server, result, extra, port } = await startServer();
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

		if(addonId) {
			// default "real", "medium" only for the test site
			const demo = await extensionContext(client, 'demo.html');
			await waitFor(() => evaluate(client, demo, `browser.storage.local.get('global').then(items => !!items.global)`), 'the settings');
			await evaluate(client, demo, `browser.storage.local.get('global').then(items => {
				const st = items.global;
				st.defaultLevel = 'real';
				st.domainLevel['127.0.0.1:${port}'] = 'medium';
				return browser.storage.local.set({ global: st });
			}).then(() => true)`);
		}

		const { context } = await client.send('browsingContext.create', { type: 'tab' });
		await client.send('browsingContext.navigate', { context, url: `http://127.0.0.1:${port}/`, wait: 'none' });

		const results = await withTimeout(result, 'the page to report positions');
		for(const request of REQUESTS) {
			const position = results[request];
			assert.ok(!position.error, `geolocation (${request}) failed: ${position.error}`);
			const moved = Math.hypot(position.lat - REAL.lat, position.lng - REAL.lng);
			assert.ok(moved > 1e-6,
				`${request} received the real location (${position.lat}, ${position.lng}): the extension did not protect it`);
		}
		const position = results.page;

		// The new window's request goes to this tab's content script, which asks
		// Firefox for the location on behalf of this tab. Firefox does not
		// locate a tab hidden behind the new window, so this may end with an
		// error; it must not be the real location.
		const { context: windowTab } = await client.send('browsingContext.create', { type: 'tab' });
		await client.send('browsingContext.navigate', { context: windowTab, url: `http://127.0.0.1:${port}/window`, wait: 'none' });
		const fromWindow = await waitFor(() => extra['new window'], 'the new window request');
		assert.ok(fromWindow.error || Math.hypot(fromWindow.lat - REAL.lat, fromWindow.lng - REAL.lng) > 1e-6,
			`a new window received the real location (${fromWindow.lat}, ${fromWindow.lng})`);
		const { contexts } = await client.send('browsingContext.getTree', { maxDepth: 0 });
		for(const c of contexts.filter(c => c.url.startsWith(`http://127.0.0.1:${port}/`) && c.context != context))
			await client.send('browsingContext.close', { context: c.context });

		let summary = `Firefox smoke passed: add-on ${id}; ${csp ? 'CSP ' : ''}page got ${position.lat.toFixed(6)}, ${position.lng.toFixed(6)}` +
			` (accuracy ${position.accuracy}) instead of the real ${REAL.lat}, ${REAL.lng}; ` +
			`its Geolocation.prototype and blank frame requests were also protected` +
			(addonId ? ' (with the default level set to real)' : '') + '; ' +
			(fromWindow.error ? `a new window's request ended with "${fromWindow.error}"` : `a new window's request got a protected location`);
		if(addonId) {
			await checkExtensionPages(client, context, port);
			summary += '; demo map and options fixed location panel rendered; page action shown after the geolocation call, kept after pushState and hidden after a reload; ' +
				'options page opened, and switched, to the warning when site access was withdrawn; its button requests access';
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
