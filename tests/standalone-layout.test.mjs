import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import postcss from "postcss";
import { parse as parseCSSValue } from "css-tree";
import { configureStandaloneLayout } from "../src/standalone-layout.js";

function browser({ matches = false, navigator = {} } = {}) {
  const classes = new Set();
  const listeners = new Set();
  const displayMode = {
    matches,
    addEventListener(event, callback) { assert.equal(event, "change"); listeners.add(callback); },
    removeEventListener(event, callback) { assert.equal(event, "change"); listeners.delete(callback); },
  };
  return {
    navigator: { userAgent: "iPhone", platform: "iPhone", maxTouchPoints: 5, ...navigator },
    document: { documentElement: { classList: { toggle(name, enabled) {
      if (enabled) classes.add(name); else classes.delete(name);
    } } } },
    matchMedia(query) { assert.equal(query, "(display-mode: standalone)"); return displayMode; },
    active: () => classes.has("is-ios-standalone"),
    change(matches) { displayMode.matches = matches; for (const update of listeners) update(); },
    listeners,
  };
}

for (const [name, options] of [
  ["iPhone Home Screen legacy flag", { navigator: { standalone: true } }],
  ["iPhone standalone display mode", { matches: true }],
  ["iPad user agent", { navigator: { userAgent: "iPad", platform: "iPad", standalone: true } }],
  ["iPad desktop user agent", { matches: true, navigator: { userAgent: "Macintosh", platform: "MacIntel" } }],
]) {
  test(`${name} enables the opaque top region`, () => {
    const window = browser(options);
    configureStandaloneLayout(window);
    assert.equal(window.active(), true);
  });
}

for (const [name, options] of [
  ["iPhone Safari tab", {}],
  ["desktop installed app", { matches: true, navigator: { userAgent: "Windows", platform: "Win32" } }],
  ["Mac installed app", { matches: true, navigator: { userAgent: "Macintosh", platform: "MacIntel", maxTouchPoints: 0 } }],
  ["Android installed app", { matches: true, navigator: { userAgent: "Android", platform: "Linux" } }],
]) {
  test(`${name} retains the existing layout`, () => {
    const window = browser(options);
    configureStandaloneLayout(window);
    assert.equal(window.active(), false);
  });
}

test("display-mode changes add and remove protection without reloading", () => {
  const window = browser();
  const dispose = configureStandaloneLayout(window);
  window.change(true);
  assert.equal(window.active(), true);
  window.change(false);
  assert.equal(window.active(), false);
  dispose();
  assert.equal(window.listeners.size, 0);
});

test("the existing iOS standalone flag remains authoritative if the media query is false", () => {
  const window = browser({ matches: true, navigator: { standalone: true } });
  configureStandaloneLayout(window);
  window.change(false);
  assert.equal(window.active(), true);
});

const [html, css, main, manifest] = await Promise.all([
  readFile(new URL("../index.html", import.meta.url), "utf8"),
  readFile(new URL("../src/styles.css", import.meta.url), "utf8"),
  readFile(new URL("../src/main.jsx", import.meta.url), "utf8"),
  readFile(new URL("../public/manifest.webmanifest", import.meta.url), "utf8").then(JSON.parse),
]);
const stylesheet = postcss.parse(css);
function rules(selector) {
  const found = [];
  stylesheet.walkRules((rule) => { if (rule.selectors.includes(selector)) found.push(rule); });
  return found;
}
function values(selector, property) {
  return rules(selector).flatMap((rule) => rule.nodes.filter((node) => node.type === "decl" && node.prop === property).map((node) => node.value));
}

test("the decorative strip is a direct body child outside the app and initialized before React", () => {
  assert.match(html, /<body>\s*<div class="standalone-top-strip" aria-hidden="true"><\/div>\s*<div id="root"><\/div>/);
  assert.ok(main.indexOf("configureStandaloneLayout(window)") < main.indexOf('createRoot(document.getElementById("root"))'));
  assert.deepEqual(values(".standalone-top-strip", "display"), ["none"]);
});

test("the standalone edge is opaque, fixed across the viewport, and cannot intercept input", () => {
  const selector = ".is-ios-standalone .standalone-top-strip";
  assert.deepEqual(values(selector, "display"), ["block"]);
  assert.deepEqual(values(selector, "position"), ["fixed"]);
  assert.deepEqual(values(selector, "inset"), ["0 0 auto"]);
  assert.deepEqual(values(selector, "background"), ["var(--paper)"]);
  assert.deepEqual(values(selector, "pointer-events"), ["none"]);
  for (const effect of ["opacity", "backdrop-filter", "-webkit-backdrop-filter", "filter", "animation", "transform"]) {
    assert.deepEqual(values(selector, effect), []);
  }
  assert.ok(Number(values(selector, "z-index")[0]) > 90, "Strip stays above gallery/viewer/import overlays");
});

test("safe-area height reserves gallery and viewer space without double padding or losing viewport height", () => {
  assert.deepEqual(values("html.is-ios-standalone", "--standalone-top-inset"), ["max(11px, env(safe-area-inset-top, 0px))"]);
  assert.deepEqual(values(".is-ios-standalone .standalone-top-strip", "height"), ["var(--standalone-top-inset)"]);
  assert.deepEqual(values(".is-ios-standalone .gallery-header", "padding-top"), ["max(var(--gallery-header-top), var(--standalone-top-inset))"]);
  assert.deepEqual(values(".gallery-header", "--gallery-header-top"), ["60px", "38px", "24px"]);
  assert.deepEqual(values(".is-ios-standalone .viewer-overlay", "top"), ["var(--standalone-top-inset)"]);
  assert.deepEqual(values(".is-ios-standalone .viewer-entry", "height"), ["calc(100vh - var(--standalone-top-inset))", "calc(100dvh - var(--standalone-top-inset))"]);
  assert.deepEqual(values("html.is-ios-standalone", "--viewer-safe-top"), ["0px"]);
  assert.ok(values(".viewer", "padding").some((value) => value.includes("var(--viewer-safe-top, env(safe-area-inset-top))")));
});

// Evaluate the real CSS length expressions for representative viewport sizes.
// This checks the geometry, not the native iOS paint/sampling behavior.
function length(value, viewportHeight, safeAreaTop) {
  const evaluate = (node) => {
    if (node.type === "Dimension") {
      if (node.unit === "px") return Number(node.value);
      assert.equal(node.unit, "dvh");
      return Number(node.value) * viewportHeight / 100;
    }
    assert.equal(node.type, "Function");
    const children = node.children.toArray();
    if (node.name === "env") {
      assert.equal(children[0].name, "safe-area-inset-top");
      return safeAreaTop;
    }
    if (node.name === "var") {
      assert.equal(children[0].name, "--standalone-top-inset");
      return length(values("html.is-ios-standalone", "--standalone-top-inset")[0], viewportHeight, safeAreaTop);
    }
    if (node.name === "calc") {
      let result = evaluate(children[0]);
      for (let index = 1; index < children.length; index += 2) {
        assert.equal(children[index].value.trim(), "-");
        result -= evaluate(children[index + 1]);
      }
      return result;
    }
    assert.ok(node.name === "min" || node.name === "max");
    return Math[node.name](...children.filter((child) => child.type !== "Operator").map(evaluate));
  };
  return evaluate(parseCSSValue(value, { context: "value" }).children.first);
}

test("import popovers reserve the strip even in short viewports, retaining centered gutters and mobile caps", () => {
  assert.deepEqual(values(".is-ios-standalone .import-popover-backdrop", "top"), ["var(--standalone-top-inset)"]);
  const panels = rules(".is-ios-standalone .import-popover");
  assert.equal(panels.length, 2);
  assert.equal(panels[1].parent.name, "media");
  assert.equal(panels[1].parent.params, "(max-width: 640px)");
  const caps = values(".is-ios-standalone .import-popover", "max-height");
  for (const { width, height, safeArea } of [
    { width: 390, height: 844, safeArea: 59 },
    { width: 390, height: 300, safeArea: 59 },
    { width: 390, height: 240, safeArea: 59 },
    { width: 390, height: 300, safeArea: 0 },
    { width: 844, height: 390, safeArea: 0 },
    { width: 768, height: 300, safeArea: 24 },
    { width: 768, height: 300, safeArea: 59 },
  ]) {
    const mobile = width <= 640;
    const strip = length(values("html.is-ios-standalone", "--standalone-top-inset")[0], height, safeArea);
    const panel = length(caps[mobile ? 1 : 0], height, safeArea);
    assert.ok(panel > 0 && panel <= height - strip - (mobile ? 0 : 48), JSON.stringify({ width, height, safeArea, panel }));
    assert.ok(panel <= 760);
    if (mobile) assert.ok(panel <= height * .88);
    const panelTop = mobile ? height - panel : strip + (height - strip - panel) / 2;
    assert.ok(panelTop >= strip, "The entire panel, including its header, stays below the strip");
  }
});

test("full-bleed viewport and current status-bar metadata and theme remain consistent", () => {
  assert.match(html, /name="viewport" content="[^"]*viewport-fit=cover/);
  assert.match(html, /name="apple-mobile-web-app-status-bar-style" content="default"/);
  const paper = values(":root", "--paper")[0];
  assert.ok(html.includes(`name="theme-color" content="${paper}"`));
  assert.equal(manifest.theme_color, paper);
  assert.equal(manifest.background_color, paper);
  assert.equal(manifest.display, "standalone");
});
