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
const TIMEOUT = 60000;

const [firefox, extension, ...flags] = process.argv.slice(2);
const csp = !flags.includes('--no-csp');
if(!firefox || !extension || flags.some(f => f != '--no-csp')) {
	console.error('usage: node scripts/smoke-firefox.js /path/to/firefox <extension dir or .zip> [--no-csp]');
	process.exit(2);
}

const PREFS = {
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
				navigator.geolocation.getCurrentPosition(
					p => report({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
					e => report({ error: e.code + ' ' + e.message }),
					{ timeout: 30000 });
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

async function main() {
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'location-guard-firefox-'));
	fs.writeFileSync(path.join(profile, 'user.js'),
		Object.entries(PREFS).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n') + '\n');

	const { server, result, port } = await startServer();
	const proc = spawn(firefox, ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port', '0', 'about:blank'],
		{ stdio: ['ignore', 'pipe', 'pipe'] });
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

		const isArchive = /\.(zip|xpi)$/.test(extension);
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

		console.log(`Firefox smoke passed: add-on ${id}; ${csp ? 'CSP ' : ''}page got ${position.lat.toFixed(6)}, ${position.lng.toFixed(6)}` +
			` (accuracy ${position.accuracy}) instead of the real ${REAL.lat}, ${REAL.lng}.`);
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
