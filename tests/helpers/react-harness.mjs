import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import React from "react";

// Persistent hook slots with controlled effects and network responses.
export function createHookHarness(code, { fetch = () => assert.fail("Unexpected network request"), modules = {}, globals = {} } = {}) {
  const slots = [];
  let cursor = 0;
  let effects = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const hooks = {
    ...React,
    useState(initial) {
      const i = cursor++;
      slots[i] ||= { value: typeof initial === "function" ? initial() : initial };
      return [slots[i].value, (value) => { slots[i].value = typeof value === "function" ? value(slots[i].value) : value; }];
    },
    useRef(value) { const i = cursor++; slots[i] ||= { current: value }; return slots[i]; },
    useEffect(effect, deps) {
      const i = cursor++;
      if (!same(slots[i]?.deps, deps)) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: effect() }; });
    },
    useCallback(callback, deps) {
      const i = cursor++;
      if (!same(slots[i]?.deps, deps)) slots[i] = { deps, callback };
      return slots[i].callback;
    },
    useMemo(callback, deps) { return hooks.useCallback(callback, deps)(); },
    useId() { return `id-${cursor++}`; },
  };
  const module = { exports: {} };
  runInNewContext(code, {
    module, exports: module.exports, React, fetch, AbortController, setInterval, clearInterval, ...globals,
    require: (name) => name === "react" ? hooks : modules[name] || (name.endsWith(".css") ? {} : new Proxy({}, { get: () => () => null })),
  });
  return {
    ...module.exports,
    render(fn, ...args) { cursor = 0; effects = []; const result = fn(...args); for (const effect of effects) effect(); return result; },
    close() { for (const slot of slots) slot?.cleanup?.(); },
  };
}

export function findElement(node, predicate) {
  if (!React.isValidElement(node)) return null;
  if (predicate(node)) return node;
  for (const child of React.Children.toArray(node.props.children)) { const found = findElement(child, predicate); if (found) return found; }
  return null;
}
