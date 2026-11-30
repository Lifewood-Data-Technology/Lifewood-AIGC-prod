// Deseret form changes of 2026-11-26: video length is 60 seconds, 180 seconds or Custom, and character reference
// pictures are retired (pictures already saved still travel and show).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { approvedFileIds, producerAspectFormat, producerBriefSections, producerDurationSeconds, type BriefRow } from "../lib/deseret-producer-brief";
import { validateIntegrationEnvelope, validateHandoffManifest } from "../lib/deseret-integration-contract";
import { createDeseretIntegrationService } from "../db/deseret-integration";
import { runWorkflowAction } from "../db/backend";
import { env } from "../runtime/node-environment";
import { contractDatabase } from "./support/contract-database";
import frozenPayload from "./fixtures/deseret-preview-payload.json" with { type: "json" };

const label = (en: string) => ({ zhCN: en, enUS: en });

function brief(duration: unknown, characters: unknown[], referenceRequired = false, referenceByPurpose = false) {
  const reference = referenceByPurpose
    ? { id: "pictures", kind: "files", label: label("Reference pictures"), required: referenceRequired, upload: { purpose: "character-reference" } }
    : { id: "pictures", kind: "files", binding: "character.referenceImages", label: label("Reference pictures"), required: referenceRequired };
  return {
    requirements: {
      definition: {
        groups: [
          { id: "book", label: label("Book"), fields: [{ id: "length", kind: "select", binding: "book.videoDurationId", label: label("Video length"),
            choices: [{ id: "60s", label: label("60 seconds") }, { id: "180s", label: label("180 seconds") }, { id: "custom", label: label("Custom") }] }] },
          { id: "characters", label: label("Characters"), fields: [{ id: "cast", kind: "repeat", binding: "creative.characters", label: label("Characters"),
            fields: [{ id: "name", kind: "text", binding: "character.name", label: label("Name") }, reference] }] },
        ],
      },
      answers: { length: duration, cast: characters },
    },
  };
}

function flatten(rows: BriefRow[]): BriefRow[] {
  return rows.flatMap(row => [row, ...flatten(row.children)]);
}

describe("selected character preview", () => {
  const [preview] = frozenPayload.files;
  const localized = [["zh", "人物预览图"], ["en", "Character preview"]] as const;

  it("labels ungrouped preview attachments in both languages", () => {
    for (const [locale, title] of localized) {
      const rows = flatten(producerBriefSections({}, [preview], locale).flatMap(section => section.rows));
      assert.deepEqual(rows.find(row => row.label === title)?.files.map(file => file.id), [preview.id]);
    }
  });

  it("uses the upload purpose when the frozen field has no label and retains notes for its person", () => {
    const input = brief("60s", [
      { _rowId: "a", name: "Ada", character_preview: [preview.id], character_preview_notes: "Keep the blue coat" },
      { _rowId: "b", name: "Ben", character_preview: [] },
    ]);
    const cast = input.requirements.definition.groups[1].fields[0];
    assert.ok("fields" in cast && Array.isArray(cast.fields));
    Object.assign(cast, { fields: [...cast.fields,
      { id: "character_preview", kind: "files", limit: 1, upload: { purpose: "character-preview" } },
      { id: "character_preview_notes", kind: "text", label: label("Notes") },
    ] });
    assert.deepEqual([...approvedFileIds(input)!], [preview.id]);
    for (const [locale, title] of localized) {
      const rows = flatten(producerBriefSections(input, [preview], locale).flatMap(section => section.rows));
      const ada = flatten(rows.find(row => row.label === "Ada")!.children);
      assert.deepEqual(ada.find(row => row.label === title)?.files.map(file => file.id), [preview.id]);
      assert.ok(ada.some(row => row.value === "Keep the blue coat"));
      assert.ok(flatten(rows.find(row => row.label === "Ben")!.children).every(row => !row.files.length && !row.missingRequired));
    }
  });

  it("accepts the Deseret-generated payload and binds the only selected file to Ada", async t => {
    const db = contractDatabase();
    t.mock.getter(env, "DB", () => db as unknown as typeof env.DB);
    const lead = "pm@example.test", sales = "sales@example.test";
    for (const [email, access] of [[lead, "project"], [sales, "client"]]) {
      db.insert("accounts", { id: email, email, name: access, status: "active", access_group: access, must_change_password: 0 });
    }
    db.insert("clients", { id: "client", name: "Client", owner_email: sales, status: "Active" });
    const unused = async () => { throw Error("Unexpected native read"); };
    const service = createDeseretIntegrationService({ db,
      config: { enabled: true, peerBaseUrl: "https://publisher.invalid", allowLoopbackHttp: false,
        incomingKeyId: "in", incomingSecret: "", outgoingKeyId: "out", outgoingSecret: "",
        clientId: "client", intakeOwnerEmail: lead, intakeDueDays: 14 },
      projectContext: unused, serviceProjectContext: unused, nativeFiles: unused, verifyNativeFiles: unused,
      createNativeProject: (payload, commit) => runWorkflowAction(lead, "project.create", payload, undefined, commit),
    });
    const envelope = (files: unknown, eventId: string) => validateIntegrationEnvelope({
      schemaVersion: 1, type: "project.handoff", eventId, projectId: "publisher-project",
      sourceRevision: "revision-1", occurredAt: "2026-11-27T00:00:00Z", payload: { ...frozenPayload, files },
    });
    try {
      const accepted = envelope(frozenPayload.files, "fixture");
      assert.equal((await service.handoff(accepted, JSON.stringify(accepted))).accepted, true);
      assert.equal(db.count("deseret_material_tasks", "file_id=?", preview.id), 1);
      assert.equal(db.count("language_projects", "language_code=?", frozenPayload.project.languageCodes[0]), 1);
      assert.equal(preview.purpose, "character-preview");
      assert.deepEqual(validateHandoffManifest(frozenPayload.files), [preview]);
      assert.deepEqual([...approvedFileIds(frozenPayload.brief)!], [preview.id]);
      for (const [locale, title] of [["zh", "角色预览图"], ["en", "Character preview"]] as const) {
        const rows = flatten(producerBriefSections(frozenPayload.brief, [preview], locale).flatMap(section => section.rows));
        const ada = flatten(rows.find(row => row.label === "Ada")!.children);
        assert.deepEqual(ada.find(row => row.label === title)?.files.map(file => file.id), [preview.id]);
        assert.ok(flatten(rows.find(row => row.label === "Ben")!.children).every(row => !row.files.length));
      }
      for (const files of [[], [{ ...preview, id: "other" }], [preview, { ...preview, id: "extra" }]]) {
        const event = envelope(files, "mismatch");
        await assert.rejects(service.handoff(event, JSON.stringify(event)), { code: "DESERET_BRIEF_FILES_MISMATCH" });
      }
      const maximum = Array.from({ length: 256 }, (_, i) => ({ ...preview, id: "file-" + i }));
      assert.doesNotThrow(() => envelope(maximum, "boundary"));
      assert.throws(() => envelope([...maximum, preview], "overflow"), /manifest/);
      assert.throws(() => envelope([{ ...preview, purpose: "p".repeat(101) }], "purpose-length"), /manifest/);
    } finally { db.sqlite.close(); }
  });
});

describe("Deseret video length", () => {
  it("reads 180 seconds as well as the earlier presets", () => {
    assert.equal(producerDurationSeconds(brief("180s", [])), 180);
    assert.equal(producerDurationSeconds(brief("60s", [])), 60);
    assert.equal(producerDurationSeconds(brief("120s", [])), 120);
  });

  it("leaves Custom and unknown lengths for people to confirm", () => {
    assert.equal(producerDurationSeconds(brief("custom", [])), undefined);
    assert.equal(producerDurationSeconds(brief("240s", [])), undefined);
    assert.equal(producerDurationSeconds(brief(null, [])), undefined);
  });
});

describe("retired character reference pictures", () => {
  const manifest = [{ id: "file-1", name: "ada.png", mimeType: "image/png", purpose: "character-reference", state: "ready" }];

  for (const [name, byPurpose] of [["bound field", false], ["upload purpose", true]] as const) {
    it(`shows no gap for an empty box (${name}), even one marked required`, () => {
      for (const required of [false, true]) {
        const rows = flatten(producerBriefSections(brief("60s", [{ _rowId: "a", name: "Ada" }, { _rowId: "b", name: "Ben", pictures: [] }], required, byPurpose), [], "en").flatMap(section => section.rows));
        assert.equal(rows.some(row => row.label === "Reference pictures"), false);
        assert.equal(rows.some(row => row.missingRequired), false);
        assert.equal(rows.some(row => row.value === "Not supplied in this version"), false);
      }
    });

    it(`still shows pictures saved before the change (${name})`, () => {
      const rows = flatten(producerBriefSections(brief("60s", [{ _rowId: "a", name: "Ada", pictures: ["file-1"] }, { _rowId: "b", name: "Ben" }], true, byPurpose), manifest, "en").flatMap(section => section.rows));
      const pictures = rows.filter(row => row.label === "Reference pictures");
      assert.equal(pictures.length, 1);
      assert.deepEqual(pictures[0].files.map(file => file.id), ["file-1"]);
    });
  }

  it("still reports a missing synopsis", () => {
    const input = brief("60s", []);
    input.requirements.definition.groups[0].fields.push({ id: "synopsis", kind: "multiline", binding: "book.synopsis", label: label("Synopsis") } as never);
    const rows = flatten(producerBriefSections(input, [], "en").flatMap(section => section.rows));
    assert.equal(rows.find(row => row.binding === "book.synopsis")?.value, "Not supplied in this version");
  });
});

// 2026-11-28: the video's aspect ratio is taken as given only when the production brief shows exactly one top-level text
// answer for it. Anything else (rows, choices, yes/no, files, nested lists, several shown answers) is stored empty and
// waits for confirmation, so nothing hidden or unapproved is written; the brief itself shows the original.
describe("aspect ratio taken from what the production brief shows", () => {
  const L = (zhCN: string, enUS: string) => ({ zhCN, enUS });
  const brief = (fields: unknown[], answers: Record<string, unknown>) => ({ requirements: { definition: { groups: [{ id: "book", fields }] }, answers } });
  const fmt = (extra: Record<string, unknown> = {}) => ({ id: "fmt", kind: "text", binding: "project.distributionFormats", label: L("画幅", "Aspect ratio"), ...extra });
  const shownText = (input: unknown) => JSON.stringify(producerBriefSections(input, [], "en").flatMap(section => section.rows));
  const platform = { id: "platform", kind: "select", label: L("平台", "Platform"), choices: [{ id: "youtube", label: L("YouTube", "YouTube") }, { id: "custom", label: L("自定义", "Custom") }] };
  const ratio = { id: "ratio", kind: "text", label: L("比例", "Ratio"), visibleWhen: { fieldId: "platform", equalsValue: "custom" } };

  it("one shown text answer is taken as given; blank, hidden and absent answers are empty and settled", () => {
    assert.deepEqual(producerAspectFormat(brief([fmt()], { fmt: " 9:16, 16:9\n1080×1350 " })), { text: "9:16, 16:9\n1080×1350", confirmed: true });
    assert.deepEqual(producerAspectFormat(brief([fmt()], { fmt: " " })), { text: "", confirmed: true });
    assert.deepEqual(producerAspectFormat(brief([fmt({ visibleWhen: { fieldId: "show", equalsValue: "yes" } })], { fmt: "9:16" })), { text: "", confirmed: true });
    assert.deepEqual(producerAspectFormat(brief([], {})), { text: "", confirmed: true });
    assert.deepEqual(producerAspectFormat({ project: { distributionFormats: " Legacy\nformat " } }), { text: "Legacy\nformat", confirmed: true });
  });

  it("of two fields with the binding, the shown one counts", () => {
    const fields = [{ id: "show", kind: "select" }, fmt({ visibleWhen: { fieldId: "show", equalsValue: "a" } }), { ...fmt({ visibleWhen: { fieldId: "show", equalsValue: "b" } }), id: "fmt2" }];
    assert.deepEqual(producerAspectFormat(brief(fields, { show: "b", fmt: "hidden", fmt2: "9:16" })), { text: "9:16", confirmed: true });
  });

  it("a withdrawn legacy answer is not shown or stored once the brief has a versioned form", () => {
    const input = { project: { distributionFormats: "9:16" }, requirements: { definition: { groups: [] }, answers: {} } };
    assert.ok(!shownText(input).includes("9:16"));
    assert.deepEqual(producerAspectFormat(input), { text: "", confirmed: true });
  });

  const structured: [string, unknown[], Record<string, unknown>, string[]][] = [
    ["rows with a hidden ratio", [{ ...fmt(), kind: "repeat", fields: [platform, ratio] }], { fmt: [{ platform: "youtube", ratio: "9:16" }] }, ["9:16"]],
    ["rows with removed keys and files", [{ ...fmt(), kind: "repeat", fields: [platform, { id: "mockups", kind: "files", label: L("样稿", "Mockups") }] }],
      { fmt: [{ platform: "youtube", obsolete: "ARCHIVE", mockups: ["file-1"] }, "9:16"] }, ["ARCHIVE", "file-1", "9:16"]],
    ["a multiple choice", [{ ...fmt(), kind: "multiselect", choices: [{ id: "portrait", label: L("9:16", "9:16") }] }], { fmt: ["portrait"] }, ["portrait"]],
    ["a yes/no answer", [{ ...fmt(), kind: "boolean" }], { fmt: false }, []],
    ["a files answer", [{ ...fmt(), kind: "files" }], { fmt: ["file-1"] }, ["file-1"]],
    ["rows without sub-fields", [fmt()], { fmt: [{ platform: "Instagram", dimensions: "1080×1350", ratio: "4:5" }] }, []],
    ["a nested binding only", [{ id: "targets", kind: "repeat", label: L("投放", "Targets"), fields: [fmt()] }], { targets: [{ fmt: "9:16" }] }, []],
  ];
  for (const [label, fields, answers, neverStored] of structured) {
    it(`${label}: nothing is written and the ratio waits for confirmation`, () => {
      const result = producerAspectFormat(brief(fields, answers));
      assert.deepEqual(result, { text: "", confirmed: false });
      for (const word of neverStored) assert.ok(!result.text.includes(word));
    });
  }

  it("counts what the workspace shows after removing retired preview text", () => {
    const cast = { id: "cast", kind: "repeat", binding: "creative.characters", label: L("人物", "Characters"), fields: [
      { id: "character_preview", kind: "text", label: L("预览", "Preview") },
      { ...fmt(), id: "own", visibleWhen: { fieldId: "character_preview", equalsValue: "" } },
    ] };
    // The frozen row still holds the retired text; the workspace removes it, which shows this character's 1:1 as well.
    const input = brief([fmt(), cast], { fmt: "9:16", cast: [{ _rowId: "a", character_preview: "retired preview", own: "1:1" }] });
    assert.deepEqual(producerAspectFormat(input), { text: "", confirmed: false });
  });

  it("a leftover single text in a files field is shown as unreadable and waits for confirmation", () => {
    const input = brief([{ ...fmt(), kind: "files" }], { fmt: "file-1" });
    assert.ok(shownText(input).includes("This attachment answer could not be read"));
    assert.ok(JSON.stringify(producerBriefSections(input, [], "zh")).includes("附件答案无法读取"));
    assert.deepEqual(producerAspectFormat(input), { text: "", confirmed: false });
  });

  it("a choice field is never plain text, even without a choice list", () => {
    for (const kind of ["select", "multiselect", "radio"]) for (const extra of [{}, { choices: [] }, { options: [] }])
      assert.deepEqual(producerAspectFormat(brief([{ ...fmt(), kind, ...extra }], { fmt: "portrait" })), { text: "", confirmed: false }, kind + JSON.stringify(extra));
    for (const kind of ["text", "multiline", "textarea", undefined])
      assert.deepEqual(producerAspectFormat(brief([{ ...fmt(), kind }], { fmt: " 9:16 " })), { text: "9:16", confirmed: true }, String(kind));
  });

  it("a single choice is not plain text: its option id never becomes the ratio", () => {
    const input = brief([{ ...fmt(), kind: "select", choices: [{ id: "portrait", label: L("9:16", "9:16") }] }], { fmt: "portrait" });
    assert.ok(shownText(input).includes("9:16"));
    assert.deepEqual(producerAspectFormat(input), { text: "", confirmed: false });
  });

  it("an older brief without a form keeps a stored ratio when its answer cannot be read", () => {
    for (const value of [[null], [""]]) assert.deepEqual(producerAspectFormat({ project: { distributionFormats: value } }), { text: "", confirmed: false }, JSON.stringify(value));
    assert.deepEqual(producerAspectFormat({ project: { distributionFormats: [] } }), { text: "", confirmed: true });
  });

  it("only the answers' own entries count: a field id such as constructor without an answer is unanswered", () => {
    const fields = [fmt(), { ...fmt(), id: "constructor", kind: "media" }];
    assert.deepEqual(producerAspectFormat(brief(fields, { fmt: "9:16" })), { text: "9:16", confirmed: true });
  });

  it("an answer that cannot be read is never settled as empty, so a stored ratio is kept", () => {
    // A list field holding a single text shows a check note; a media field shows nothing. Both wait for confirmation.
    const list = brief([{ ...fmt(), kind: "repeat", fields: [platform] }], { fmt: "9:16" });
    assert.ok(shownText(list).includes("This answer could not be read"));
    assert.ok(JSON.stringify(producerBriefSections(list, [], "zh")).includes("此答案无法读取"));
    assert.deepEqual(producerAspectFormat(list), { text: "", confirmed: false });
    const media = brief([{ ...fmt(), kind: "media" }], { fmt: "9:16" });
    assert.ok(!shownText(media).includes("9:16"));
    assert.deepEqual(producerAspectFormat(media), { text: "", confirmed: false });
    // A field declaring a choice list, even an empty one, is a choice.
    assert.deepEqual(producerAspectFormat(brief([{ ...fmt(), kind: undefined, options: [] }], { fmt: "portrait" })), { text: "", confirmed: false });
    // Deseret sends choices:null on text fields; those stay plain text.
    assert.deepEqual(producerAspectFormat(brief([{ ...fmt(), choices: null }], { fmt: "9:16" })), { text: "9:16", confirmed: true });
  });
});
