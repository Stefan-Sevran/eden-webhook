const assert = require("node:assert/strict");
const test = require("node:test");
const { createClinicFactReview } = require("../clinic-fact-review");

function output(value, citations = []) {
  return Response.json({
    status: "completed",
    output: [{ type: "message", content: [{
      type: "output_text", text: JSON.stringify(value),
      annotations: citations.map(url => ({ type: "url_citation", url, title: "Public clinic details" }))
    }] }]
  });
}

function comparisonResult(findings) {
  return Response.json({ choices: [{ message: { content: JSON.stringify({ findings }) } }] });
}

test("checks cited website details without exposing saved facts to web search", async () => {
  const website = "https://clinic.example.com";
  const hours = website + "/hours";
  const providers = website + "/team";
  const uncited = website + "/services";
  const unrelated = "https://unrelated.example.com/";
  const input = {
    locationId: "clinic-1",
    facts: { hours: "Friday 9 am to 5 pm", privateNotes: "Private intake notes" },
    sources: { websiteUrl: website + "/?privateTrackingCode=111", revision: 2 }
  };
  const prompts = [];
  const runner = createClinicFactReview({ openaiKey: "testing", fetchImpl: async (_url, options) => {
    const body = JSON.parse(options.body);
    prompts.push(body);
    if (body.tools) {
      assert.deepEqual(body.tools[0].filters.allowed_domains, ["clinic.example.com"]);
      assert.equal(JSON.parse(body.input).sourceUrl, website + "/");
      assert.doesNotMatch(options.body, /Friday 9 am|Private intake|privateTrackingCode/);
      return output({ evidence: [
        { field: "hours", value: "Friday 10 am to 5 pm", sourceUrl: hours },
        { field: "providers", value: "Dr. Example", sourceUrl: providers },
        { field: "address", value: "Unrelated address", sourceUrl: unrelated },
        { field: "services", value: "Uncited treatment", sourceUrl: uncited },
        { field: "privateNotes", value: "Unrequested data", sourceUrl: hours }
      ] }, [hours, providers, unrelated]);
    }
    const comparison = JSON.parse(body.messages[1].content);
    assert.deepEqual(comparison.clinicFacts, { hours: input.facts.hours });
    assert.deepEqual(comparison.evidence.map(item => item.field), ["hours", "providers"]);
    return comparisonResult([
      { id: 1, status: "differs", note: "Friday opening differs by an hour." },
      { id: 2, status: "public_only", note: "The website lists a provider." }
    ]);
  } });
  const result = await runner.run(input);
  assert.equal(prompts.length, 2);
  assert.equal(result.sourceRevision, 2);
  assert.deepEqual(result.findings.map(item => item.status), ["differs", "public_only"]);
  assert.equal(result.findings[0].url, hours);
  assert.deepEqual(result.missingFields, ["services", "address", "bookingRules"]);
  await assert.rejects(runner.run(input), { status: 429 });
});

test("uses only the exact Maps listing and limits it to address and hours", async () => {
  const short = "https://maps.app.goo.gl/abc";
  const listing = "https://www.google.com/maps?cid=12345";
  const other = "https://www.google.com/maps?cid=98765";
  const runner = createClinicFactReview({ openaiKey: "testing", fetchImpl: async (url, options) => {
    if (options.method === "HEAD") {
      assert.equal(url, short);
      assert.equal(options.redirect, "manual");
      return new Response(null, { status: 302, headers: { location: listing } });
    }
    const body = JSON.parse(options.body);
    if (body.tools) {
      assert.equal(url, "https://api.openai.com/v1/responses");
      assert.equal(JSON.parse(body.input).sourceUrl, listing);
      return output({ evidence: [
        { field: "address", value: "12 Example Way", sourceUrl: listing },
        { field: "hours", value: "10 am to 4 pm", sourceUrl: other },
        { field: "bookingRules", value: "Unsupported claim", sourceUrl: listing }
      ] }, [listing, other]);
    }
    assert.equal(url, "https://api.openai.com/v1/chat/completions");
    return comparisonResult([]);
  } });
  const result = await runner.run({
    locationId: "clinic-2", facts: {}, sources: { mapsUrl: short, revision: 1 }
  });
  assert.deepEqual(result.sources, [{ kind: "maps", status: "found" }]);
  assert.deepEqual(result.findings.map(item => [item.field, item.status]), [["address", "needs_review"]]);
  assert.deepEqual(result.missingFields, ["hours"]);
});

test("returns a partial review when the website provider fails", async () => {
  const listing = "https://www.google.com/maps?cid=24680";
  const runner = createClinicFactReview({ openaiKey: "testing", log: () => {}, fetchImpl: async (_url, options) => {
    const body = JSON.parse(options.body);
    if (!body.tools) return comparisonResult([{ id: 1, status: "agrees", note: "Same address." }]);
    if (JSON.parse(body.input).sourceUrl === listing) {
      return output({ evidence: [{ field: "address", value: "12 Example Way", sourceUrl: listing }] }, [listing]);
    }
    return Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 });
  } });
  const result = await runner.run({
    locationId: "clinic-3", facts: { address: "12 Example Way" },
    sources: { websiteUrl: "https://clinic.example.com", mapsUrl: listing }
  });
  assert.deepEqual(result.sources, [{ kind: "website", status: "unavailable" }, { kind: "maps", status: "found" }]);
  assert.equal(result.findings[0].status, "agrees");
});

test("retries a search capability rejection with the alternative model", async () => {
  const page = "https://clinic.example.com/";
  const models = [];
  const runner = createClinicFactReview({ openaiKey: "testing", fetchImpl: async (_url, options) => {
    const body = JSON.parse(options.body);
    if (!body.tools) return comparisonResult([]);
    models.push(body.model);
    if (models.length === 1) return Response.json({ error: { code: "model_not_found" } }, { status: 404 });
    return output({ evidence: [{ field: "hours", value: "9 am to 5 pm", sourceUrl: page }] }, [page]);
  } });
  const result = await runner.run({ locationId: "clinic-5", sources: { websiteUrl: page } });
  assert.deepEqual(models, ["gpt-4.1-mini", "gpt-6.3-astra"]);
  assert.equal(result.findings[0].field, "hours");
});

test("keeps cited evidence when automatic comparison is unavailable", async () => {
  const page = "https://clinic.example.com/";
  const runner = createClinicFactReview({ openaiKey: "testing", log: () => {}, fetchImpl: async (url) =>
    url.endsWith("/responses")
      ? output({ evidence: [{ field: "hours", value: "9 am to 5 pm", sourceUrl: page }] }, [page])
      : new Response(null, { status: 400 })
  });
  const result = await runner.run({ locationId: "clinic-6", sources: { websiteUrl: page } });
  assert.equal(result.findings[0].status, "needs_review");
  assert.equal(result.findings[0].url, page);
  assert.match(result.findings[0].note, /Automatic comparison was unavailable/);
});

test("reviews require a source and cannot follow an unrelated short-link redirect", async () => {
  let calls = 0;
  const short = "https://maps.app.goo.gl/abc";
  const runner = createClinicFactReview({ openaiKey: "testing", fetchImpl: async (url, options) => {
    calls += 1;
    if (options.method === "HEAD") {
      assert.equal(url, short);
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } });
    }
    assert.equal(url, "https://api.openai.com/v1/responses");
    const body = JSON.parse(options.body);
    assert.equal(JSON.parse(body.input).sourceUrl, short);
    return output({ evidence: [] });
  } });
  await assert.rejects(runner.run({ locationId: "clinic-4", sources: {} }), { status: 400 });
  assert.equal(calls, 0);
  const result = await runner.run({
    locationId: "clinic-4", sources: { mapsUrl: short, websiteUrl: "http://127.0.0.1/" }
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.sources, [{ kind: "website", status: "unverified" }, { kind: "maps", status: "unverified" }]);
  assert.deepEqual(result.findings, []);
});
