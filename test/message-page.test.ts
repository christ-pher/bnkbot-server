import test from "node:test";
import assert from "node:assert/strict";
import { messagePage } from "../src/message-page.ts";

const all = Array.from({length: 73}, (_, i) => ({id: String(i)}));
const page = (query: string) => messagePage(all, new URLSearchParams(query));

test("latest page and exclusive older pages reconstruct history across appends", () => {
  const latest = page("limit=30");
  assert.deepEqual(latest, {messages: all.slice(43), hasMore: true, totalCount: 73});
  const middle = messagePage([...all,{id:"new"}],new URLSearchParams("limit=30&before=43"));
  assert.equal(middle.hasMore, true);
  const first = page("limit=30&before=13");
  assert.equal(first.hasMore, false);
  assert.deepEqual([...first.messages, ...middle.messages, ...latest.messages], all);
});

test("legacy reads, missing cursors, exact pages, and upper bound", () => {
  assert.deepEqual(page("").messages, all);
  assert.deepEqual(page("limit=30&before=missing").messages, []);
  assert.equal(page("limit=73").hasMore, false);
  assert.equal(messagePage(Array(500).fill(all[0]), new URLSearchParams("limit=999")).messages.length, 400);
});
