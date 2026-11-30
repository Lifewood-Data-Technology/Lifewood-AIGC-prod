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
let Brief: typeof import("../app/DeseretProducerBrief.tsx").default;
const originalFetch = globalThis.fetch;
before(async () => {
  React = await import("react");
  ReactDOM = await import("react-dom/client");
  Brief = (await import("../app/DeseretProducerBrief.tsx")).default;
  globalThis.fetch = async () => new Response(null, { status: 404 });
});
after(() => { globalThis.fetch = originalFetch; window.close(); });

// 2026-11-28: characters with similar names (Mira, Mira 1, Mira 2) must read as separate people. Each one is a card with its
// picture, name and short facts first, then its descriptions, instead of one long list of rows.
const L = (zhCN: string, enUS: string) => ({ zhCN, enUS });
const choice = (id: string, binding: string, label: ReturnType<typeof L>, options: [string, ReturnType<typeof L>][]) =>
  ({ id, kind: "select", binding, label, choices: options.map(([value, text]) => ({ id: value, label: text })) });
const brief = { requirements: { definition: { groups: [{ id: "characters", label: L("人物", "Characters"), fields: [{
  id: "cast", kind: "repeat", binding: "creative.characters", label: L("人物", "Characters"), fields: [
    { id: "character_name", kind: "text", binding: "character.name", label: L("姓名", "Name"), required: true },
    choice("character_role", "character.roleTypeId", L("角色类型", "Role type"), [["lead", L("主角", "Lead")], ["support", L("配角", "Supporting")]]),
    choice("character_gender", "character.genderId", L("性别", "Gender"), [["female", L("女", "Female")]]),
    { id: "character_appearance", kind: "text", binding: "character.appearance", label: L("外貌", "Appearance") },
    { id: "character_preview", kind: "files", label: L("人物预览", "Character preview"), upload: { purpose: "character-preview" } },
  ] }] }] }, answers: { cast: [
    { _rowId: "a", character_name: "米拉", character_role: "lead", character_gender: "female", character_appearance: "深色短卷发", character_preview: ["p1"] },
    { _rowId: "b", character_name: "米1", character_role: "support", character_appearance: "棕色长发", character_preview: ["p2"] },
    { _rowId: "c", character_name: "米2", character_appearance: "银色短发", character_preview: [] },
    { _rowId: "d", character_appearance: "没有名字", character_preview: ["p3"] },
  ] } } };
const files: BriefFile[] = [
  { id: "p1", name: "mira.png", mimeType: "image/png", purpose: "character-preview", state: "ready", nativeVersionId: "v1" },
  { id: "p2", name: "mira-1.png", mimeType: "image/png", purpose: "character-preview", state: "running" },
  { id: "p3", name: "nameless.png", mimeType: "image/png", purpose: "character-preview", state: "failed" },
];

for (const locale of ["zh", "en"] as const) {
  it(`shows each character as its own card with picture, name and facts (${locale})`, async () => {
    const zh = locale === "zh";
    const host = window.document.createElement("div");
    window.document.body.append(host);
    const root = ReactDOM.createRoot(host);
    try {
      await React.act(async () => root.render(React.createElement(Brief, { brief, files, locale })));
      const cards = [...host.querySelectorAll(".deseret-cast > li")];
      assert.equal(cards.length, 4);
      assert.deepEqual(cards.map(card => card.querySelector("h5")?.textContent), ["米拉", "米1", "米2", zh ? "人物 4" : "Characters 4"]);
      // The picture comes first in every card, so each person is recognized by face before reading.
      assert.ok(cards[0].querySelector(".deseret-cast-portrait .deseret-image-thumb"));
      assert.equal(cards[0].querySelector(".deseret-cast-portrait button.icon-button")?.getAttribute("aria-label"), (zh ? "下载 " : "Download ") + "mira.png");
      assert.deepEqual(cards.slice(1).map(card => card.querySelector(".deseret-cast-portrait")?.textContent),
        zh ? ["预览图待接收", "无预览图", "预览图暂不可用"] : ["Preview awaiting transfer", "No preview", "Preview unavailable"]);
      // Here the signed picture address is refused (fetch answers 404), so the <img> has no address: the download stays in flow.
      assert.equal(cards[0].querySelector(".deseret-cast-portrait .icon-button")!.matches(overlay), false);
      // The compact card hides "Enlarge image" only over a picture with an address, so here the label stays.
      assert.equal(cards[0].querySelector(".deseret-image-thumb > span:last-child")!.matches(".deseret-cast-portrait .deseret-image-thumb:has(img[src]) > span:last-child"), false);
      // Short choices become facts beside the name; the name is the card title and is not repeated as a row.
      assert.deepEqual([...cards[0].querySelectorAll(".deseret-cast-facts > li")].map(item => item.textContent),
        zh ? ["角色类型：主角", "性别：女"] : ["Role type: Lead", "Gender: Female"]);
      assert.deepEqual([...cards[0].querySelectorAll(".deseret-cast-details dt")].map(item => item.textContent), [zh ? "外貌" : "Appearance"]);
      assert.equal(cards[2].querySelector(".deseret-cast-facts"), null);
      // A missing name stays visible as a gap instead of being hidden by the card title.
      assert.ok(cards[3].querySelector(".deseret-cast-details")?.textContent?.includes(zh ? "本版未提供" : "Not supplied in this version"));
    } finally {
      await React.act(async () => root.unmount());
      host.remove();
    }
  });
}

// The overlay rule of deseret-production.css: only a picture with an address carries the download button.
const overlay = ".deseret-cast-portrait .deseret-brief-files li:has(.deseret-image-thumb img[src]) > .icon-button";

it("the download sits on the picture once the picture has an address", async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ url: "https://s3.ap-southeast-1.wasabisys.com/b/p.png", expiresAt: 3600000 }),
    { status: 200, headers: { "content-type": "application/json" } });
  try {
    const { host, close } = await render(brief, files, "en");
    try {
      await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
      const card = host.querySelector(".deseret-cast > li")!;
      assert.ok(card.querySelector(".deseret-image-thumb img[src]"));
      assert.equal(card.querySelector(".deseret-cast-portrait .icon-button")!.matches(overlay), true);
    } finally { await close(); }
  } finally { globalThis.fetch = async () => new Response(null, { status: 404 }); }
});

async function render(input: unknown, manifest: BriefFile[], locale: "zh" | "en") {
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = ReactDOM.createRoot(host);
  await React.act(async () => root.render(React.createElement(Brief, { brief: input, files: manifest, locale })));
  return { host, close: async () => { await React.act(async () => root.unmount()); host.remove(); } };
}

// The payload Deseret actually sends: the character type is a select without a binding (character_type), and animals add
// short text answers (animal_age, animal_sex). These belong beside the name too.
const { readFileSync } = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
const payload = JSON.parse(readFileSync(new URL("./fixtures/deseret-preview-payload.json", import.meta.url), "utf8"));
for (const locale of ["zh", "en"] as const) {
  it(`the frozen Deseret payload puts the character type and short animal facts beside the name (${locale})`, async () => {
    const zh = locale === "zh";
    const input = structuredClone(payload.brief);
    input.requirements.answers.cast.push({ _rowId: "rex", character_type: "animal", character_name: "Rex", animal_age: "3", animal_sex: zh ? "公" : "Male", character_preview: [] });
    const manifest = payload.files.map((file: BriefFile) => ({ ...file, state: "ready", nativeVersionId: "v-" + file.id }));
    const { host, close } = await render(input, manifest, locale);
    try {
      const cards = [...host.querySelectorAll(".deseret-cast > li")];
      const facts = (card: Element) => [...card.querySelectorAll(".deseret-cast-facts > li")].map(item => item.textContent);
      const details = (card: Element) => [...card.querySelectorAll(".deseret-cast-details dt")].map(item => item.textContent);
      assert.deepEqual(cards.map(card => card.querySelector("h5")?.textContent), ["Ada", "Ben", "Rex"]);
      assert.deepEqual(facts(cards[0]), [zh ? "角色类型：人物" : "Character type: Human"]);
      assert.ok(!details(cards[0]).includes(zh ? "角色类型" : "Character type"));
      assert.deepEqual(facts(cards[2]), zh ? ["角色类型：动物", "年龄：3", "性别：公"] : ["Character type: Animal", "Age: 3", "Sex: Male"]);
      assert.ok(cards[0].querySelector(".deseret-cast-portrait .deseret-image-thumb"));
    } finally { await close(); }
  });

  it(`an empty required preview stays visible as a gap, an empty optional one does not (${locale})`, async () => {
    const zh = locale === "zh";
    for (const required of [true, false]) {
      const input = { requirements: { definition: { groups: [{ id: "characters", label: L("人物", "Characters"), fields: [{
        id: "cast", kind: "repeat", binding: "creative.characters", label: L("人物", "Characters"), fields: [
          { id: "character_name", kind: "text", binding: "character.name", label: L("姓名", "Name"), required: true },
          { id: "character_preview", kind: "files", label: L("人物预览", "Character preview"), required, upload: { purpose: "character-preview" } },
        ] }] }] }, answers: { cast: [{ _rowId: "b", character_name: "Ben", character_preview: [] }] } } };
      const { host, close } = await render(input, [], locale);
      try {
        const card = host.querySelector(".deseret-cast > li")!;
        assert.equal(card.querySelector(".deseret-cast-portrait")?.textContent, zh ? "无预览图" : "No preview");
        const gap = [...card.querySelectorAll(".deseret-cast-details > div")].find(row => row.querySelector("dt")?.textContent === (zh ? "人物预览" : "Character preview"));
        assert.equal(gap?.querySelector("dd")?.textContent, required ? (zh ? "本版未提供" : "Not supplied in this version") : undefined);
      } finally { await close(); }
    }
  });

  it(`an unreadable preview answer does not hide the picture of a second preview field (${locale})`, async () => {
    const zh = locale === "zh";
    const preview = (id: string) => ({ id, kind: "files", label: L("人物预览", "Character preview"), upload: { purpose: "character-preview" } });
    const input = { requirements: { definition: { groups: [{ id: "characters", label: L("人物", "Characters"), fields: [{
      id: "cast", kind: "repeat", binding: "creative.characters", label: L("人物", "Characters"), fields: [
        { id: "character_name", kind: "text", binding: "character.name", label: L("姓名", "Name"), required: true }, preview("old"), preview("new"),
      ] }] }] }, answers: { cast: [{ _rowId: "a", character_name: "米拉", old: "leftover", new: ["P"] }] } } };
    const manifest: BriefFile[] = [{ id: "P", name: "preview.png", mimeType: "image/png", purpose: "character-preview", state: "ready", nativeVersionId: "vp" }];
    const { host, close } = await render(input, manifest, locale);
    try {
      const card = host.querySelector(".deseret-cast > li")!;
      assert.ok(card.querySelector(".deseret-cast-portrait .deseret-image-thumb"));
      assert.ok(card.querySelector(".deseret-cast-details")?.textContent?.includes(zh ? "附件答案无法读取" : "This attachment answer could not be read"));
    } finally { await close(); }
  });

  it(`a picture shared with an older reference field keeps every reference file in the card (${locale})`, async () => {
    const zh = locale === "zh";
    const input = { requirements: { definition: { groups: [{ id: "characters", label: L("人物", "Characters"), fields: [{
      id: "cast", kind: "repeat", binding: "creative.characters", label: L("人物", "Characters"), fields: [
        { id: "character_name", kind: "text", binding: "character.name", label: L("姓名", "Name"), required: true },
        { id: "character_reference", kind: "files", binding: "character.referenceImages", label: L("参考图", "References"), upload: { purpose: "character-reference" } },
        { id: "character_preview", kind: "files", label: L("人物预览", "Character preview"), upload: { purpose: "character-preview" } },
      ] }] }] }, answers: { cast: [{ _rowId: "a", character_name: "米拉", character_reference: ["P", "R"], character_preview: ["P"] }] } } };
    const manifest: BriefFile[] = [
      { id: "P", name: "preview.png", mimeType: "image/png", purpose: "character-preview", state: "ready", nativeVersionId: "vp" },
      { id: "R", name: "turnaround.png", mimeType: "image/png", purpose: "character-reference", state: "ready", nativeVersionId: "vr" },
    ];
    const { host, close } = await render(input, manifest, locale);
    try {
      const card = host.querySelector(".deseret-cast > li")!;
      assert.equal(card.querySelectorAll(".deseret-cast-portrait button.icon-button").length, 1);
      assert.equal(card.querySelector(".deseret-cast-portrait button.icon-button")?.getAttribute("aria-label"), (zh ? "下载 " : "Download ") + "preview.png");
      const reference = [...card.querySelectorAll(".deseret-cast-details > div")].find(row => row.querySelector("dt")?.textContent === (zh ? "参考图" : "References"));
      assert.deepEqual([...reference!.querySelectorAll(".brief-file-name")].map(name => name.textContent), ["preview.png", "turnaround.png"]);
    } finally { await close(); }
  });
}

// 2026-11-28: the download sits on the picture's bottom edge, opposite "Enlarge image", instead of below the picture.
it("the download button is part of the picture, not a separate row under it", () => {
  const style = window.document.head.appendChild(window.document.createElement("style"));
  style.textContent = readFileSync(new URL("../app/deseret-production.css", import.meta.url), "utf8");
  const host = window.document.body.appendChild(window.document.createElement("div"));
  // Only a real picture carries the button. Without one (a failed decode, a file with no thumbnail, proxy transfer) the
  // button stays in the card's flow, so it never covers "Enlarge image" or drifts out of its card.
  host.innerHTML = '<div class="deseret-cast-portrait" id="picture"><ul class="deseret-brief-files"><li data-media="image"><div class="deseret-file-preview"><button class="deseret-image-thumb"><img alt=""><span>Enlarge image</span></button></div><button class="icon-button">D</button></li></ul></div>'
    + '<div class="deseret-cast-portrait" id="failed"><ul class="deseret-brief-files"><li data-media="image"><div class="deseret-file-preview"><button class="deseret-image-thumb"><span>Enlarge image</span></button></div><button class="icon-button">D</button></li></ul></div>'
    + '<div class="deseret-cast-portrait" id="tiff"><ul class="deseret-brief-files"><li><span class="brief-file-name">a.tiff</span><button class="icon-button">D</button></li></ul></div>'
    + '<div class="deseret-cast-portrait" id="proxy"><ul class="deseret-brief-files"><li data-media="image"><div class="deseret-file-preview"><span>Attachment preview is unavailable on this connection.</span></div><button class="icon-button">D</button></li></ul></div>';
  try {
    // jsdom cannot evaluate :has(), so the overlay itself is measured in real Chrome (output/array-aspect/overlay-chrome.log).
    // Here: the overlay rule is scoped to a picture that drew, and the states without one keep the button in flow.
    const css = style.textContent;
    assert.ok(css.includes(overlay + " {\n  position:absolute;"));
    assert.equal(window.getComputedStyle(host.querySelector("#picture li")!).position, "relative");
    for (const id of ["failed", "tiff", "proxy"])
      assert.notEqual(window.getComputedStyle(host.querySelector(`#${id} .icon-button`)!).position, "absolute", id);
  } finally { style.remove(); host.remove(); }
});

// Found in the 8.6 browser check (2026-11-28): the download icon in the publisher-file list had no size and drew as an empty box.
it("the publisher-file list draws its download icon at a visible size", () => {
  const style = window.document.head.appendChild(window.document.createElement("style"));
  style.textContent = readFileSync(new URL("../app/deseret-production.css", import.meta.url), "utf8");
  const host = window.document.body.appendChild(window.document.createElement("div"));
  host.innerHTML = '<section class="deseret-producer-brief"><ul class="brief-receipts"><li><span class="brief-file-name">a.png</span><button class="icon-button"><svg viewBox="0 0 24 24"></svg></button></li></ul></section>';
  try {
    const icon = window.getComputedStyle(host.querySelector(".brief-receipts .icon-button svg")!);
    assert.equal(icon.width, "1.125rem");
    assert.equal(icon.height, "1.125rem");
  } finally { style.remove(); host.remove(); }
});
