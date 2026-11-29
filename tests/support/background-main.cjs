// Main-process entry used instead of .obsidian-unpacked/main.js when Obsidian
// must stay in the background (automated runs): it must never take the OS
// focus away from the user's frontmost app.
//
// - activation policy "accessory": no Dock icon, the app is not activated on launch
// - BrowserWindow#show / #showInactive / #focus / app.focus -> no-op: Obsidian
//   creates every window with show:false and later calls show()/focus(), so
//   patching the prototype keeps the vault window, Settings popout, etc. off
//   the screen (showInactive alone still draws the window above the user's).
// Renderer focus is emulated over CDP by the harness instead (document.hasFocus()).
const path = require("node:path");
const { app, BrowserWindow, webContents } = require("electron");
if (process.platform === "darwin") {
	app.setActivationPolicy?.("accessory");
	app.dock?.hide();
}
const proto = BrowserWindow.prototype;
// Never put a window on screen: showInactive() still draws the window above the
// user's windows (it only skips taking the keyboard focus). Playwright drives
// hidden windows fine as long as they keep painting (see browser-window-created).
proto.show = function () {};
proto.showInactive = function () {};
proto.focus = function () {};
proto.moveTop = function () {};
app.focus = () => {};
// Popout windows (Settings in Obsidian 1.13+) come from window.open: Electron
// builds them from setWindowOpenHandler's overrideBrowserWindowOptions and shows
// them natively unless show:false, so force show:false there.
app.on("web-contents-created", (_e, wc) => {
	const orig = wc.setWindowOpenHandler.bind(wc);
	wc.setWindowOpenHandler = (handler) =>
		orig((details) => {
			const r = handler(details);
			if (r && r.action === "allow") {
				r.overrideBrowserWindowOptions = {
					...(r.overrideBrowserWindowOptions ?? {}),
					show: false,
				};
			}
			return r;
		});
});
app.on("browser-window-created", (_e, w) => {
	// Keep rendering and timers running while hidden.
	w.webContents.setBackgroundThrottling(false);
	// Belt and braces: if anything still shows the window, make it invisible
	// and move it off every display.
	w.on("show", () => {
		w.setOpacity(0);
		w.setPosition(-30000, -30000);
	});
});
// Diagnostics: when does the app become active, and which window gets focus?
if (process.env.OBSIDIAN_BG_LOG) {
	const fs = require("node:fs");
	const log = (m) =>
		fs.appendFileSync(
			process.env.OBSIDIAN_BG_LOG,
			`${new Date().toISOString()} ${m}\n`,
		);
	app.on("did-become-active", () => log("did-become-active"));
	app.on("did-resign-active", () => log("did-resign-active"));
	app.on("browser-window-focus", (_e, w) =>
		log(`browser-window-focus ${w.id} ${w.getTitle()}`),
	);
	app.on("browser-window-created", (_e, w) =>
		log(`browser-window-created ${w.id}`),
	);
}
require(path.join(process.env.OBSIDIAN_UNPACKED_DIR, "main.js"));
