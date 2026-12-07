// Regression (2026-12-07): clicking the caption of a <label> that wraps a SelectControl forwarded the
// click to the hidden native <select>, which opened the browser's own picker (narrow, unstyled, anchored
// at the value) on project-list and other DataList filters. A caption click must open the custom menu.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createRequire, register } from "node:module";
import type { ReactElement } from "react";

register("./support/tsx-load.mjs", import.meta.url);
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: {url: string; pretendToBeVisual: boolean}) => { window: Window & typeof globalThis };
};
const { window } = new JSDOM("<!doctype html><html><body></body></html>", {url:"https://aigc.test/",pretendToBeVisual:true});
for (const key of ["window","document","navigator","HTMLElement","HTMLInputElement","HTMLSelectElement","Node","Element","Event","CustomEvent","MouseEvent","PointerEvent","FocusEvent","KeyboardEvent","getComputedStyle","localStorage","sessionStorage"])
  Object.defineProperty(globalThis,key,{ configurable:true,writable:true,value:key==="window"?window:Reflect.get(window,key) });
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
Object.assign(window.HTMLElement.prototype,{ scrollIntoView() { /* JSDOM has no layout; the menu calls this on open. */ } });

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let SelectControl: typeof import("../app/SelectControl").default;
before(async () => {
  React = await import("react");
  ({createRoot} = await import("react-dom/client"));
  SelectControl = (await import("../app/SelectControl.tsx")).default;
});
after(() => window.close());

async function mount(element: ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await React.act(async () => root.render(element));
  return {host, close:async () => {await React.act(async () => root.unmount()); host.remove();}};
}
const field = (wrapper?: string) => {
  const select = React.createElement(SelectControl, {locale:"zh", value:"all", onChange:() => {}},
    React.createElement("option", {value:"all"}, "全部项目"), React.createElement("option", {value:"overdue"}, "项目逾期"));
  const label = React.createElement("label", {className:"data-list-field"}, React.createElement("span", {className:"caption"}, "项目范围"), select);
  return wrapper ? React.createElement("div", {className:wrapper}, label) : label;
};

for (const [name, wrapper] of [["DataList toolbar", "data-list-toolbar"], ["a plain form label", undefined], ["a label nested in another anchor", "query-inline-field"]] as const) {
  test(`caption click on ${name} opens the custom menu and never the native picker`, async () => {
    const {host, close} = await mount(field(wrapper));
    try {
      const native = host.querySelector<HTMLSelectElement>(".select-native")!;
      let nativeClicks = 0;
      native.addEventListener("click", () => nativeClicks++);
      await React.act(async () => host.querySelector<HTMLElement>(".caption")!.click());
      assert.equal(nativeClicks, 0, "the label must not forward the click to the hidden native select");
      assert.ok(document.querySelector(".select-popup"), "the custom menu opens");
      assert.equal(document.activeElement, host.querySelector(".select-trigger"));
    } finally { await close(); }
  });
}
