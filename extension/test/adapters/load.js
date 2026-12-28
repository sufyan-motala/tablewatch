// Loads lib.js + the opentable adapter into a jsdom page built from a fixture. No network.
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const EXT = path.join(__dirname, "..", "..");
const read = (p) => fs.readFileSync(p, "utf8");

// jsdom has no layout: innerText is undefined and nothing has a size. Approximate both.
function patch(window) {
  const P = window.HTMLElement.prototype;
  if (!Object.getOwnPropertyDescriptor(P, "innerText")) {
    Object.defineProperty(P, "innerText", { get() { return this.textContent; }, configurable: true });
  }
  Object.defineProperty(P, "offsetWidth", { get() { return 1; }, configurable: true });
}

function load(fixture, url = "https://www.opentable.com/r/some-restaurant-toronto") {
  const dom = new JSDOM(read(path.join(__dirname, "fixtures", fixture)), { url, runScripts: "outside-only" });
  patch(dom.window);
  // lib.js declares `const TW` at top level; expose it so the adapter and the test share it.
  dom.window.eval(read(path.join(EXT, "lib.js")) + "\nwindow.TW = TW;");
  dom.window.eval(read(path.join(EXT, "sites", "opentable.js")));
  return { window: dom.window, virtualConsole: dom.virtualConsole, site: dom.window.TW.siteFor(dom.window.location) };
}
module.exports = { load };
