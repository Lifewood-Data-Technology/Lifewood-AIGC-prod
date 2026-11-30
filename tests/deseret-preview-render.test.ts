import { after, before, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire, register } from "node:module";
import type { BriefFile } from "../lib/deseret-producer-brief";

register("./support/tsx-load.mjs", import.meta.url);
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
};
const { window } = new JSDOM('<meta name="lifewood-file-transfer" content="direct"><body></body>', { url: "https://aigc.example.test" });
for (const name of ["window", "document", "navigator", "HTMLElement", "Node", "Element", "Event"] as const) {
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: name === "window" ? window : window[name] });
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let React: typeof import("react"), ReactDOM: typeof import("react-dom/client");
let Files: typeof import("../app/DeseretProducerBrief.tsx").DeseretBriefFiles;
const originalFetch = globalThis.fetch;
before(async () => {
  React = await import("react");
  ReactDOM = await import("react-dom/client");
  Files = (await import("../app/DeseretProducerBrief.tsx")).DeseretBriefFiles;
  globalThis.fetch = async () => new Response(null, { status: 404 });
});
after(() => { globalThis.fetch = originalFetch; window.close(); });

for (const locale of ["zh", "en"] as const) {
  for (const format of ["png", "jpeg", "webp"]) {
    it(`only offers a ready, readable ${format} preview and its named download (${locale})`, async () => {
      const host = window.document.createElement("div");
      const root = ReactDOM.createRoot(host);
      const file: BriefFile = { id: "preview", name: "Ada-" + "X".repeat(180) + "." + format,
        mimeType: "image/" + format, purpose: "character-preview" };
      try {
        for (const [state, nativeVersionId, count] of [["pending", undefined, 0], ["ready", undefined, 0], ["running", "native", 0], ["ready", "native", 1]] as const) {
          await React.act(async () => root.render(React.createElement(Files, { files: [{ ...file, state, nativeVersionId }], visible: true, locale })));
          assert.equal(host.querySelectorAll("button.icon-button").length, count);
          assert.equal(host.querySelectorAll(".deseret-image-thumb").length, count);
          if (count) assert.equal(host.querySelector("button.icon-button")?.getAttribute("aria-label"), (locale === "zh" ? "下载 " : "Download ") + file.name);
        }
      } finally { await React.act(async () => root.unmount()); }
    });
  }
}
