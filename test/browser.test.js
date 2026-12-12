const assert = require('node:assert/strict');
const { test } = require('node:test');

// Minimal WebExtensions mock, installed before browser.js is loaded.
let stored = {};
let activeTabs = [];
const sentMessages = [];
global.browser = {
	runtime: {
		getManifest() { return { update_url: 'https://example.test/' }; },	// disables debug logging
		onMessage: { addListener() {} },
		sendMessage(id, message, cb) { sentMessages.push([null, message]); cb(null); }
	},
	storage: {
		local: {
			get(key, cb) { cb({ [key]: stored[key] }); },
			set(items, cb) { Object.assign(stored, structuredClone(items)); cb(); },
			clear(cb) { stored = {}; cb(); }
		}
	},
	tabs: {
		query(filter, cb) { cb(activeTabs); },
		sendMessage(tabId, message, cb) { sentMessages.push([tabId, message]); cb({ callUrl: 'https://tab.test/' }); }
	}
};

const Browser = require('../src/js/common/browser');

test('storage defaults are not shared with callers', async () => {
	const st = await Browser.storage.get();
	assert.deepEqual(st.cachedPos, {});
	st.cachedPos.medium = { epoch: 1, position: {} };
	st.paused = true;

	await Browser.storage.clear();
	const fresh = await Browser.storage.get();
	assert.deepEqual(fresh.cachedPos, {}, 'restoring defaults must not keep a cached position');
	assert.equal(fresh.paused, false);
	assert.deepEqual(Browser.storage._default.cachedPos, {});
});

test('getCallUrl returns null when there is no active tab', async () => {
	activeTabs = [];
	sentMessages.length = 0;
	assert.equal(await Browser.gui.getCallUrl(null), null);
	assert.equal(sentMessages.length, 0, 'no message is sent without a tab');

	activeTabs = [{ id: 5 }];
	assert.equal(await Browser.gui.getCallUrl(null), 'https://tab.test/');
	assert.equal(sentMessages[0][0], 5);
});
