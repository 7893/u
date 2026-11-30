import test from "node:test";
import assert from "node:assert/strict";
import { attachEventBridge, buildTrackUrl, createProbe } from "../src/probe.mjs";

test("buildTrackUrl encodes query params cleanly", () => {
  const url = buildTrackUrl("/u/track", { event: "file_download", vid: "abc", sid: "123" });
  assert.equal(url, "/u/track?ev=file_download&vid=abc&sid=123");
});

test("createProbe tracks events via fetch mock and CustomEvent bridge", async () => {
  const sent = [];
  const fakeWindow = new EventTarget();
  const fakeFetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return { status: 204 };
  };
  const probe = createProbe({
    endpoint: "/t",
    win: fakeWindow,
    doc: null,
    nav: { userAgent: "test" },
    perf: { now: () => 42 },
    fetchFn: fakeFetch,
  });
  const detach = attachEventBridge(probe, fakeWindow);

  fakeWindow.dispatchEvent(
    new CustomEvent("telemetry:track", {
      detail: { event: "pdf_view_open", detail: { filename: "a.pdf", total_pages: 3 } },
    })
  );
  await new Promise((r) => setTimeout(r, 10));
  detach();

  assert.equal(sent.length, 1);
  assert.match(sent[0].url, /^\/t\?ev=pdf_view_open&vid=[0-9a-f]{24}&sid=[0-9a-f]{16}$/);
  assert.equal(sent[0].body.seq, 1);
  assert.equal(sent[0].body.detail.filename, "a.pdf");
});
