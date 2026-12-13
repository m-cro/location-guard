#!/usr/bin/env node

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const chrome = process.argv[2];
const extensionDir = path.resolve(process.argv[3] || 'build/chrome');
if(!chrome) {
	console.error('Set CHROME to a Chrome for Testing or Chromium executable.');
	process.exit(2);
}

function delay(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

async function cdp(url) {
	const socket = new WebSocket(url);
	const pending = new Map();
	const listeners = new Map();
	let nextId = 1;
	let closed = false;
	await new Promise((resolve, reject) => {
		socket.addEventListener('open', resolve, { once: true });
		socket.addEventListener('error', reject, { once: true });
	});
	socket.addEventListener('close', () => {
		closed = true;
		for(const entry of pending.values()) entry.reject(new Error('Chrome DevTools connection closed'));
		pending.clear();
	});
	socket.addEventListener('message', event => {
		const message = JSON.parse(event.data);
		if(message.id) {
			const entry = pending.get(message.id);
			if(!entry) return;
			pending.delete(message.id);
			if(message.error) entry.reject(new Error(message.error.message));
			else entry.resolve(message.result);
		} else {
			for(const listener of listeners.get(message.method) || []) listener(message.params);
		}
	});
	return {
		send(method, params = {}) {
			const id = nextId++;
			return new Promise((resolve, reject) => {
				if(closed) return reject(new Error('Chrome DevTools connection is closed'));
				pending.set(id, { resolve, reject });
				socket.send(JSON.stringify({ id, method, params }));
			});
		},
		on(method, listener) {
			if(!listeners.has(method)) listeners.set(method, []);
			listeners.get(method).push(listener);
		},
		close() { socket.close(); }
	};
}

async function fetchJson(url, options) {
	const response = await fetch(url, options);
	if(!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
	return response.json();
}

async function waitFor(read, predicate, label, timeoutMs = 15000) {
	const end = Date.now() + timeoutMs;
	let value;
	do {
		value = await read();
		if(predicate(value)) return value;
		await delay(100);
	} while(Date.now() < end);
	throw new Error(`Timed out waiting for ${label}; last value: ${JSON.stringify(value)}`);
}

async function evaluate(page, expression) {
	const result = await page.send('Runtime.evaluate', {
		expression,
		awaitPromise: true,
		returnByValue: true
	});
	if(result.exceptionDetails)
		throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
	return result.result.value;
}

async function pageForTarget(targetId, listTargets) {
	const target = await waitFor(
		async () => (await listTargets()).find(item => item.id === targetId && item.webSocketDebuggerUrl),
		Boolean,
		`CDP page target ${targetId}`
	);
	return cdp(target.webSocketDebuggerUrl);
}

async function main() {
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'location-guard-chrome-smoke-'));
	const localServer = http.createServer((request, response) => {
		response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		if(request.url === '/popup') return response.end('<!doctype html><title>popup</title>');
		response.end(`<!doctype html><meta charset="utf-8"><title>Location Guard Geo Smoke</title><body>
		<script>
		// also through known bypasses: the native method on Geolocation.prototype,
		// and the geolocation of a new about:blank frame and of a new window
		function locate(key, geolocation, getCurrentPosition) {
			getCurrentPosition.call(geolocation, position => {
				document.body.dataset[key] = JSON.stringify({ latitude: position.coords.latitude, longitude: position.coords.longitude, accuracy: position.coords.accuracy });
			}, error => { document.body.dataset[key] = JSON.stringify({ error: error.message }); }, { timeout: 10000 });
		}
		locate('position', navigator.geolocation, navigator.geolocation.getCurrentPosition);
		locate('prototype', navigator.geolocation, Geolocation.prototype.getCurrentPosition);
		const frame = document.createElement('iframe');
		document.body.appendChild(frame);
		const frameGeo = frame.contentWindow.navigator.geolocation;
		locate('frame', frameGeo, frameGeo.getCurrentPosition);
		const popup = window.open('/popup');
		const popupGeo = popup.navigator.geolocation;
		locate('popup', popupGeo, popupGeo.getCurrentPosition);
		</script></body>`);
	});
	await new Promise(resolve => localServer.listen(0, '127.0.0.1', resolve));
	const localUrl = `http://localhost:${localServer.address().port}/`;
	const args = [
		'--headless=new',
		'--disable-gpu',
		'--disable-popup-blocking',
		'--no-first-run',
		'--no-default-browser-check',
		`--user-data-dir=${profile}`,
		'--remote-debugging-port=0',
		`--load-extension=${extensionDir}`,
		'about:blank'
	];
	const browser = spawn(chrome, args, { stdio: ['ignore', 'pipe', 'pipe'] });
	let output = '';
	for(const stream of [browser.stdout, browser.stderr])
		stream.on('data', chunk => { output = (output + chunk).slice(-6000); });
	const browsers = new Set();
	const pages = new Set();
	let killedByScript = false;
	let spawnError;
	browser.on('error', error => { spawnError = error; });
	try {
		const activePort = path.join(profile, 'DevToolsActivePort');
		const portFile = await waitFor(() => {
			if(spawnError) throw spawnError;
			if(browser.exitCode !== null || browser.signalCode)
				throw new Error(`Chrome exited with code ${browser.exitCode}, signal ${browser.signalCode}. Recent output:\n${output}`);
			try { return fs.readFileSync(activePort, 'utf8').trim().split(/\r?\n/); }
			catch { return null; }
		}, value => value && /^\d+$/.test(value[0]), 'Chrome ephemeral DevTools port file', 20000);
		const debugPort = Number(portFile[0]);
		const versionUrl = `http://127.0.0.1:${debugPort}/json/version`;
		const version = await waitFor(async () => {
			try { return await fetchJson(versionUrl); }
			catch { return null; }
		}, value => value && value.webSocketDebuggerUrl, 'Chrome DevTools endpoint', 20000);
		const browserCdp = await cdp(version.webSocketDebuggerUrl);
		browsers.add(browserCdp);
		await browserCdp.send('Browser.grantPermissions', {
			origin: localUrl.slice(0, localUrl.indexOf('/', 'http://'.length)),
			permissions: ['geolocation']
		});
		const listTargets = () => fetchJson(`http://127.0.0.1:${debugPort}/json/list`);
		const extensionTarget = await waitFor(
			async () => (await listTargets()).find(item => item.type === 'service_worker' && /chrome-extension:\/\/[^/]+\/js\/service-worker\.js$/.test(item.url)),
			Boolean,
			'Location Guard service worker'
		);
		const extensionId = extensionTarget.url.match(/^chrome-extension:\/\/([^/]+)/)[1];
		const demoCreated = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
		const demoTarget = await waitFor(
			async () => (await listTargets()).find(item => item.id === demoCreated.targetId),
			Boolean,
			'Location Guard demo page'
		);
		const demo = await pageForTarget(demoTarget.id, listTargets);
		pages.add(demo);
		const demoErrors = [];
		await demo.send('Runtime.enable');
		demo.on('Runtime.exceptionThrown', event => demoErrors.push(event.exceptionDetails.exception?.description || event.exceptionDetails.text));
		await demo.send('Page.navigate', { url: `chrome-extension://${extensionId}/demo.html` });
		const demoInfo = await waitFor(
			() => evaluate(demo, '({title: document.title, ready: document.readyState, map: !!document.querySelector("#demoMap.gm-map .gm-tiles"), grid: !!document.querySelector("#demoMap .map-offline-note")})'),
			state => state && state.ready === 'complete' && state.map && state.grid,
			'demo page map and offline grid rendering'
		);
		assert.match(demoInfo.title, /Location Guard/);

		const optionsTarget = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
		const options = await pageForTarget(optionsTarget.targetId, listTargets);
		pages.add(options);
		await options.send('Runtime.enable');
		await options.send('Network.enable');
		const pageErrors = [];
		const requests = [];
		options.on('Runtime.exceptionThrown', event => pageErrors.push(event.exceptionDetails.exception?.description || event.exceptionDetails.text));
		options.on('Network.requestWillBeSent', event => requests.push(event.request.url));
		await options.send('Page.navigate', { url: `chrome-extension://${extensionId}/options.html#fixedPos` });
		const controls = await waitFor(
			() => evaluate(options, `({
				ready: document.readyState,
				latitude: document.getElementById('fixedLatitude')?.value,
				longitude: document.getElementById('fixedLongitude')?.value,
				grid: !!document.querySelector('#fixedPosMap .map-offline-note')
			})`),
			state => state && state.ready === 'complete' && state.latitude !== undefined && state.grid,
			'Options UI controls and offline map grid'
		);
		await evaluate(options, `(() => {
			document.getElementById('defaultLevel').value = 'fixed';
			document.getElementById('defaultLevel').dispatchEvent(new Event('change', {bubbles:true}));
			return true;
		})()`);
		await waitFor(() => evaluate(options, "chrome.storage.local.get('global').then(items => items.global?.defaultLevel)"), value => value === 'fixed', 'saved default fixed privacy level');
		await evaluate(options, `(() => {
			const fixed = document.getElementById('fixedPosNoAPI');
			fixed.checked = true;
			fixed.dispatchEvent(new Event('change', {bubbles:true}));
			return true;
		})()`);
		await waitFor(() => evaluate(options, "chrome.storage.local.get('global').then(items => items.global?.fixedPosNoAPI)"), value => value === true, 'saved disable-geolocation option');
		await evaluate(options, `(() => {
			document.getElementById('fixedLatitude').value = '37.421999';
			document.getElementById('fixedLongitude').value = '-122.084057';
			document.getElementById('saveFixedCoordinates').click();
			return true;
		})()`);
		await waitFor(
			() => evaluate(options, "chrome.storage.local.get('global').then(items => items.global?.fixedPos)"),
			value => value && Math.abs(value.latitude - 37.421999) < 1e-9 && Math.abs(value.longitude + 122.084057) < 1e-9,
			'saved fixed coordinates'
		);

		const geoTarget = await browserCdp.send('Target.createTarget', { url: localUrl });
		const geoPage = await pageForTarget(geoTarget.targetId, listTargets);
		pages.add(geoPage);
		const positions = await waitFor(
			() => evaluate(geoPage, `(() => {
				const d = document.body.dataset;
				return d.position && d.prototype && d.frame && d.popup ? { page: JSON.parse(d.position), prototype: JSON.parse(d.prototype), frame: JSON.parse(d.frame), popup: JSON.parse(d.popup) } : null;
			})()`),
			Boolean,
			'fixed geolocation responses on localhost'
		);
		for(const [request, value] of Object.entries(positions)) {
			assert.ok(!value.error, `geolocation (${request}) failed: ${value.error}`);
			assert.ok(Math.abs(value.latitude - 37.421999) < 1e-9, `unexpected latitude (${request}): ${value.latitude}`);
			assert.ok(Math.abs(value.longitude + 122.084057) < 1e-9, `unexpected longitude (${request}): ${value.longitude}`);
			assert.equal(value.accuracy, 10, `unexpected accuracy (${request})`);
		}
		const position = positions.page;
		// Withdraw the access to websites as the user can ("Site access: On click"
		// in chrome://extensions, through that page's API), then restore it.
		const extensionsTarget = await browserCdp.send('Target.createTarget', { url: 'chrome://extensions/' });
		const extensionsPage = await pageForTarget(extensionsTarget.targetId, listTargets);
		pages.add(extensionsPage);
		await waitFor(() => evaluate(extensionsPage, "typeof chrome.developerPrivate?.updateExtensionConfiguration == 'function'"), Boolean, 'chrome://extensions');
		const setHostAccess = hostAccess => evaluate(extensionsPage,
			`chrome.developerPrivate.updateExtensionConfiguration({ extensionId: '${extensionId}', hostAccess: '${hostAccess}' }).then(() => true)`);
		const accessState = page => evaluate(page, `Promise.all([
				chrome.permissions.contains({ origins: ['http://*/*', 'https://*/*'] }), chrome.action.getBadgeText({}), chrome.action.getTitle({})
			]).then(([access, badge, title]) => ({ access, badge, title, hash: location.hash, warning: document.getElementById('siteAccessWarning')?.hidden === false }))`);
		const optionsTargets = async () => (await listTargets()).filter(t => t.url.startsWith(`chrome-extension://${extensionId}/options.html`));

		// with no options page open, the background opens one with the warning
		await browserCdp.send('Target.closeTarget', { targetId: optionsTarget.targetId });
		await waitFor(optionsTargets, targets => targets.length == 0, 'the options page to close');
		await setHostAccess('ON_CLICK');
		const [opened] = await waitFor(optionsTargets, targets => targets.length == 1, 'the background to open the options page');
		const warned = await pageForTarget(opened.id, listTargets);
		pages.add(warned);
		await warned.send('Runtime.enable');
		warned.on('Runtime.exceptionThrown', event => pageErrors.push(event.exceptionDetails.exception?.description || event.exceptionDetails.text));
		const withheld = await waitFor(() => accessState(warned), state => !state.access && state.badge === '!' && state.warning,
			'the warning about the withdrawn site access');
		assert.match(withheld.title, /No access to websites/);

		// with one open on another panel, it switches to the warning
		await setHostAccess('ON_ALL_SITES');
		await waitFor(() => accessState(warned), state => state.access && state.badge === '' && !state.warning, 'the warning to clear once access is restored');
		await evaluate(warned, "location.hash = 'levels'; true");
		await setHostAccess('ON_CLICK');
		await waitFor(() => accessState(warned), state => !state.access && state.badge === '!' && state.warning && state.hash === '#options',
			'the open options page to switch to the warning');
		assert.equal((await optionsTargets()).length, 1, 'no second options page is opened');
		const popupTarget = await browserCdp.send('Target.createTarget', { url: `chrome-extension://${extensionId}/popup.html` });
		const popup = await pageForTarget(popupTarget.targetId, listTargets);
		pages.add(popup);
		await waitFor(() => evaluate(popup, "document.readyState == 'complete' && !document.getElementById('siteAccessItem').hidden"), Boolean,
			'the popup to show the missing site access');
		await browserCdp.send('Target.closeTarget', { targetId: popupTarget.targetId });

		// the button asks for access during a real click (Chrome then shows its
		// own permission dialog, which a headless test cannot answer)
		await evaluate(warned, `(() => {
			const request = chrome.permissions.request;
			window.__siteAccessRequests = [];
			chrome.permissions.request = function(perms) { __siteAccessRequests.push(perms); return request.call(this, perms); };
			return true;
		})()`);
		await warned.send('Page.bringToFront');
		const button = await evaluate(warned, `(() => { const r = document.getElementById('grantSiteAccess').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
		for(const type of ['mousePressed', 'mouseReleased'])
			await warned.send('Input.dispatchMouseEvent', { type, x: button.x, y: button.y, button: 'left', clickCount: 1 });
		assert.equal(await waitFor(() => evaluate(warned, 'JSON.stringify(__siteAccessRequests)'), value => value !== '[]', 'the access request'),
			JSON.stringify([{ origins: ['http://*/*', 'https://*/*'] }]));

		await setHostAccess('ON_ALL_SITES');
		await waitFor(() => accessState(warned), state => state.access && state.badge === '' && !state.warning, 'the warning to clear once access is restored');

		await delay(250);
		assert.deepEqual([...demoErrors, ...pageErrors], [], `Extension page JavaScript errors: ${[...demoErrors, ...pageErrors].join('; ')}`);
		assert.ok(!requests.some(url => {
			try { return /^tile\.openstreetmap\.(?:org|de)$/i.test(new URL(url).hostname); }
			catch { return false; }
		}), 'offline default requested public OSM tiles');

		console.log(`Chrome smoke passed: extension ${extensionId}; demo rendered; Options controls/grid rendered; fixed localhost geolocation ${position.latitude}, ${position.longitude} (also through Geolocation.prototype, a blank frame and a new window); site access warning shown when access was withdrawn (options page opened, or switched to, badge, title, popup) and cleared when restored; no options exceptions or public OSM tile requests.`);
		console.log(`Options controls observed: latitude=${controls.latitude}, longitude=${controls.longitude}.`);
	} finally {
		for(const page of pages) page.close();
		for(const client of browsers) client.close();
		await new Promise(resolve => localServer.close(resolve));
		if(browser.exitCode === null) {
			killedByScript = true;
			browser.kill('SIGTERM');
			await Promise.race([new Promise(resolve => browser.once('exit', resolve)), delay(3000)]);
			if(browser.exitCode === null) browser.kill('SIGKILL');
		}
		fs.rmSync(profile, { recursive: true, force: true });
		if(!killedByScript && browser.exitCode !== 0 && browser.exitCode !== null) {
			throw new Error(`Chrome exited with ${browser.exitCode}. Recent output:\n${output}`);
		}
	}
}

main().catch(error => {
	console.error(error.stack || error);
	process.exitCode = 1;
});
