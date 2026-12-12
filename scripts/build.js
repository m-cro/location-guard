// Bundles the extension's scripts with esbuild.
//
//   node scripts/build.js <build dir> [--service-worker]
//
// Output layout (same as the former browserify build):
//   js/common.js           the common modules, exposed on a global
//   js/main.js, js/content/content.js, js/gui/*.js
//                          entry points that use the common modules from
//                          js/common.js (which must be loaded first)
//   js/content/inject.js   self-contained, runs in the page's MAIN world
//   js/service-worker.js   self-contained background (Chromium MV3 only)
//
// Sharing the common modules matters: on the demo page demo.js and content.js
// are separate <script>s that must see the same Browser object.
//
// No minification and no syntax lowering: content.js injects the source of
// injectedCode and PostRPC._code into pages as text, so those functions must
// not reference esbuild helpers.
//
const path = require('node:path');
const esbuild = require('esbuild');

const [buildDir, ...flags] = process.argv.slice(2);
if(!buildDir || flags.some(f => f != '--service-worker')) {
	console.error('usage: node scripts/build.js <build dir> [--service-worker]');
	process.exit(2);
}
const serviceWorker = flags.includes('--service-worker');

const SRC = path.join(__dirname, '..', 'src', 'js');
const OUT = path.join(buildDir, 'js');
const GLOBAL = '__locationGuardCommon';

// module name => source path (without .js)
const COMMON = {
	browser_base: 'common/browser_base',
	browser:      'common/browser',
	util:         'common/util',
	'post-rpc':   'common/post-rpc',
	laplace:      'common/laplace',
};
const commonByPath = new Map(
	Object.entries(COMMON).map(([name, file]) => [path.join(SRC, file), name])
);

const ENTRIES = [
	'main.js',
	'content/content.js',
	'gui/options.js',
	'gui/demo.js',
	'gui/popup.js',
	'gui/faq.js',
];

// Resolves requires of the common modules to the copies exposed by js/common.js
const useCommonBundle = {
	name: 'use-common-bundle',
	setup(build) {
		build.onResolve({ filter: /^\./ }, args => {
			const name = commonByPath.get(path.resolve(args.resolveDir, args.path).replace(/\.js$/, ''));
			return name ? { path: name, namespace: 'lg-common' } : undefined;
		});
		build.onLoad({ filter: /.*/, namespace: 'lg-common' }, args => ({
			contents: `module.exports = globalThis.${GLOBAL}[${JSON.stringify(args.path)}];`,
			loader: 'js',
		}));
	},
};

const options = {
	bundle: true,
	platform: 'browser',
	format: 'iife',
	logLevel: 'warning',
};

async function main() {
	const commonEntry = Object.entries(COMMON)
		.map(([name, file]) => `\t${JSON.stringify(name)}: require(${JSON.stringify('./' + file)}),`)
		.join('\n');

	const builds = [
		esbuild.build({
			...options,
			stdin: { contents: `globalThis.${GLOBAL} = {\n${commonEntry}\n};\n`, resolveDir: SRC, sourcefile: 'common.js' },
			outfile: path.join(OUT, 'common.js'),
		}),
		esbuild.build({
			...options,
			entryPoints: ENTRIES.map(e => path.join(SRC, e)),
			outbase: SRC,
			outdir: OUT,
			plugins: [useCommonBundle],
		}),
		esbuild.build({
			...options,
			entryPoints: [path.join(SRC, 'content/inject.js')],
			outfile: path.join(OUT, 'content/inject.js'),
		}),
	];
	if(serviceWorker)
		builds.push(esbuild.build({
			...options,
			entryPoints: [path.join(SRC, 'main.js')],
			outfile: path.join(OUT, 'service-worker.js'),
		}));

	await Promise.all(builds);
}

main().catch(err => {
	// esbuild has already printed its own build errors
	if(!err.errors) console.error(err);
	process.exit(1);
});
