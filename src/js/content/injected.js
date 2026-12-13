// Replaces navigator.geolocation in the page. Runs in the page's MAIN world, from
// inject.js (a MAIN world content script), or directly by content.js on the demo page.
//
module.exports = function(PostRPC) {
	if(navigator.geolocation) {		// the geolocation API exists
		var prpc;
		function getPostRPC() {
			// create a PostRPC object only when getCurrentPosition is called. This
			// avoids having our own postMessage handler on every page
			if(!prpc)
				prpc = new PostRPC('page-content', window, window, window.origin);	// This PostRPC is created by the injected code!
			return prpc;
		}
		const handlers = {};
		let nextHandler = 0;
		let watchUpdateRegistered = false;
		function registerWatchUpdate() {
			if(watchUpdateRegistered) return;
			getPostRPC().register('watchUpdate', function(handler, success, position, done) {
				const watch = handlers[handler];
				if(!watch || !watch.active) return;
				const cb = success ? watch.success : watch.error;
				if(cb) cb(position);
				if(done) {
					watch.active = false;
					delete handlers[handler];
				}
			});
			watchUpdateRegistered = true;
		}

		// We replace the geolocation methods with our own, on Geolocation.prototype:
		// replacing them only on navigator.geolocation would leave the native ones
		// reachable from the prototype (or by deleting ours). The page never gets
		// the native methods: the content script calls them in its own js
		// environment, which does not see these replacements.
		// Frames have their own Geolocation.prototype; this code runs in every
		// frame, including about:blank ones (match_about_blank in manifest.json).
		const geo = Object.getPrototypeOf(navigator.geolocation);

		geo.getCurrentPosition = async function(cb1, cb2, options) {
			// call getNoisyPosition on the content-script
			// call cb1 on success, cb2 on failure
			try {
				// Preserve the native geolocation timeout. Add a small allowance for
				// the content/page message round trip when the caller set one.
				const rpcTimeout = options && Number.isFinite(options.timeout) ? options.timeout + 10000 : 0;
				const res = await getPostRPC().call('getNoisyPosition', [options], rpcTimeout);
				const cb = res.success ? cb1 : cb2;
				if(cb) cb(res.position);
			} catch(err) {
				if(cb2) cb2({ code: 2, message: err && err.message || 'Position unavailable' });
			}
		};

		geo.watchPosition = function(cb1, cb2, options) {
			// The content script decides whether the watch can expose real position
			// data. The page never invokes the captured native watchPosition itself.
			const handler = nextHandler++;
			const watch = { active: true, success: cb1, error: cb2 };
			handlers[handler] = watch;
			registerWatchUpdate();

			getPostRPC().call('startWatch', [handler, options]).then(started => {
				if(!started && watch.active) {
					watch.active = false;
					delete handlers[handler];
					if(cb2) cb2({ code: 2, message: 'Position unavailable' });
				}
			}).catch(err => {
				if(watch.active && cb2) cb2({ code: 2, message: err && err.message || 'Position unavailable' });
				watch.active = false;
				delete handlers[handler];
			});
			return handler;
		};

		geo.clearWatch = function (handler) {
			const watch = handlers[handler];
			if(watch) {
				watch.active = false;
				delete handlers[handler];
				getPostRPC().call('stopWatch', [handler]).catch(() => {});
			}
		};

		// A window from window.open starts with an about:blank document of this
		// page's origin, which the page can use before the window's own content
		// scripts run. Give it our methods right away; its content scripts
		// replace them when they run.
		const open = window.open;
		if(typeof open == 'function') {
			window.open = function() {
				const win = open.apply(this, arguments);
				try {
					const winGeo = win && win.navigator.geolocation && Object.getPrototypeOf(win.navigator.geolocation);
					if(winGeo && winGeo !== geo)
						for(const name of ['getCurrentPosition', 'watchPosition', 'clearWatch'])
							winGeo[name] = geo[name];
				} catch(err) {
					// not accessible (eg. another origin), so not by the page either
				}
				return win;
			};
		}
	}
};
