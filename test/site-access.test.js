const assert = require('node:assert/strict');
const { test } = require('node:test');

// WebExtensions mock for the main (background) script of a Chromium build,
// installed before browser.js is loaded.
function event() {
	const listeners = [];
	return {
		listeners,
		addListener(fn) { listeners.push(fn); },
		fire(...args) { return Promise.all(listeners.map(fn => fn(...args))); },
	};
}

let siteAccess = true;
let optionsOpened = 0;
let optionsPageOpen = false;		// an open options page answers showSiteAccessWarning
const containsCalls = [];
const badges = new Map();		// tabId -> { text, title }

function badge(tabId) {
	if(!badges.has(tabId)) badges.set(tabId, {});
	return badges.get(tabId);
}

global.browser = {
	runtime: {
		getManifest() { return { update_url: 'https://example.test/', action: {} }; },	// no debug logging; browser action
		onMessage: event(),
		onInstalled: event(),
		onStartup: event(),
		openOptionsPage() { optionsOpened++; return Promise.resolve(); },
		sendMessage(id, message, cb) { cb(message.method == 'showSiteAccessWarning' && optionsPageOpen ? true : null); },
	},
	permissions: {
		onAdded: event(),
		onRemoved: event(),
		contains(perms) { containsCalls.push(perms); return Promise.resolve(siteAccess); },
		request() { return Promise.resolve(true); },
	},
	storage: {
		local: {
			_st: {},
			get(key, cb) { cb({ [key]: this._st[key] }); },
			set(items, cb) { Object.assign(this._st, structuredClone(items)); cb(); },
		}
	},
	tabs: {
		query(filter, cb) { cb([]); },
		sendMessage(tabId, message, cb) { cb(null); },
		create() {},
		remove() {},
	},
	action: {
		setTitle({ tabId, title }) { badge(tabId).title = title; },
		setBadgeText({ tabId, text }) { badge(tabId).text = text; },
		setBadgeBackgroundColor() {},
		setPopup() {},
		setIcon(details, cb) { cb(); },
	},
};

const Browser = require('../src/js/common/browser');
Browser.init('main');

// lets the listeners' promise chains finish
const settle = () => new Promise(resolve => setTimeout(resolve, 10));

test('site access is checked for the host_permissions of manifest.json', async () => {
	containsCalls.length = 0;
	siteAccess = true;
	assert.equal(await Browser.permissions.hasSiteAccess(), true);
	// the same list is asserted for host_permissions in manifest.test.js
	assert.deepEqual(containsCalls, [{ origins: ['http://*/*', 'https://*/*'] }]);
});

test('withdrawing site access opens the options page and marks the icon', async () => {
	await settle();
	optionsOpened = 0;
	siteAccess = false;
	await browser.permissions.onRemoved.fire({ origins: ['http://*/*', 'https://*/*'] });
	await settle();
	assert.equal(optionsOpened, 1, 'the options page explains the missing access');
	assert.equal(badge(null).text, '!');
	assert.match(badge(null).title, /No access to websites/);

	// granting it again clears the icon, without opening anything
	siteAccess = true;
	await browser.permissions.onAdded.fire({ origins: ['http://*/*', 'https://*/*'] });
	await settle();
	assert.equal(optionsOpened, 1);
	assert.equal(badge(null).text, '');
	assert.doesNotMatch(badge(null).title, /No access/);
});

test('an update without site access opens the options page', async () => {
	optionsOpened = 0;
	siteAccess = true;
	await browser.runtime.onInstalled.fire({ reason: 'update' });
	await settle();
	assert.equal(optionsOpened, 0, 'nothing is opened when access is there');

	siteAccess = false;
	await browser.runtime.onInstalled.fire({ reason: 'update' });
	await settle();
	assert.equal(optionsOpened, 1);
});

test('an open options page shows the warning instead of a new one', async () => {
	optionsOpened = 0;
	siteAccess = false;
	optionsPageOpen = true;
	try {
		await browser.permissions.onRemoved.fire({ origins: ['http://*/*'] });
		await settle();
		assert.equal(optionsOpened, 0);
	} finally {
		optionsPageOpen = false;
	}
});

test('the listeners that wake the background are registered at startup', () => {
	assert.ok(browser.permissions.onRemoved.listeners.length >= 1);
	assert.ok(browser.permissions.onAdded.listeners.length >= 1);
	assert.ok(browser.runtime.onStartup.listeners.length >= 1);
});
