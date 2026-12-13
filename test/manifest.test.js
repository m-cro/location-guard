const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

// same preprocessing as the Makefile's build rule
function manifestFor(target) {
	const output = execFileSync('cpp', ['-P', `-Dis_${target}`, 'src/manifest.json'], { encoding: 'utf8' });
	return JSON.parse(output.replace(/^\s*\/\/.*$/gm, ''));
}

function assertCommonMV3(manifest) {
	assert.equal(manifest.manifest_version, 3);
	assert.deepEqual(manifest.permissions, ['storage']);
	assert.deepEqual(manifest.host_permissions, ['http://*/*', 'https://*/*']);
	assert.ok(!manifest.web_accessible_resources, 'no page-loadable scripts are needed with a MAIN world content script');

	const main = manifest.content_scripts.find(script => script.world === 'MAIN');
	assert.ok(main, 'geolocation is replaced by a MAIN world content script');
	assert.deepEqual(main.js, ['js/content/inject.js']);
	assert.equal(main.run_at, 'document_start');
	assert.equal(main.all_frames, true);

	// blank frames share the page's origin and must not expose native geolocation
	for(const script of manifest.content_scripts) {
		assert.equal(script.all_frames, true);
		assert.equal(script.match_about_blank, true);
		assert.equal(script.match_origin_as_fallback, true);
	}
}

for(const target of ['chrome', 'edge', 'opera']) {
	test(`${target} builds a Chromium MV3 manifest`, () => {
		const manifest = manifestFor(target);
		assertCommonMV3(manifest);
		assert.equal(manifest.background.service_worker, 'js/service-worker.js');
		assert.ok(!manifest.background.scripts);
		assert.ok(manifest.action);
		assert.ok(!manifest.page_action);
		assert.ok(!manifest.browser_specific_settings);
	});
}

test('Firefox builds an MV3 manifest with an event page and page action', () => {
	const manifest = manifestFor('firefox');
	assertCommonMV3(manifest);
	assert.deepEqual(manifest.background, { scripts: ['js/common.js', 'js/main.js'] });
	assert.ok(manifest.page_action);
	assert.ok(!manifest.action);
	const gecko = manifest.browser_specific_settings.gecko;
	assert.equal(gecko.id, 'location-guard-r-thak@r-thak.github.io');
	assert.equal(gecko.strict_min_version, '140.0', 'data_collection_permissions needs Firefox 140 (MAIN world content scripts need 128)');
});
