import { test } from "node:test";
import assert from "node:assert/strict";
import { tokenize, chunkText, searchChunks } from "../voice/vector.js";
import {
  emptyIndex, mergeDocument, extractPdfText, searchVault, vaultStatus,
} from "../drive-vault.js";
import { tokenHasScopes, unionScopes } from "../auth.js";

// Minimal localStorage shim for the vault's local fallback backend.
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

test("tokenize drops stopwords/short tokens and keeps Tamil words", () => {
  assert.deepEqual(tokenize("The milk and eggs"), ["milk", "eggs"]);
  assert.ok(tokenize("வணக்கம் நன்றி").includes("வணக்கம்"));
});

test("chunkText splits long text with overlap and always terminates", () => {
  const text = Array.from({ length: 80 }, (_, i) => `Sentence number ${i} about grocery budgeting.`).join(" ");
  const chunks = chunkText(text, { maxChars: 300, overlap: 50 });
  assert.ok(chunks.length > 3);
  assert.ok(chunks.every((c) => c.length <= 330));
  assert.deepEqual(chunkText(""), []);
  assert.deepEqual(chunkText("short"), ["short"]);
});

test("mergeDocument + searchChunks ranks the matching document first", () => {
  const index = emptyIndex();
  mergeDocument(index, {
    fileId: "f1", name: "receipt.txt", storage: "drive",
    text: "Whole Foods receipt. Organic milk $5.99. Free range eggs $6.49. Total paid $68.45.",
  });
  mergeDocument(index, {
    fileId: "f2", name: "refund.txt", storage: "drive",
    text: "Refund policy: fourteen days from delivery. Call support to start a return.",
  });
  const milkHits = searchChunks(index.chunks, "how much was the milk total");
  assert.equal(milkHits[0].doc, "f1");
  const refundHits = searchChunks(index.chunks, "refund return policy days");
  assert.equal(refundHits[0].doc, "f2");
  // Re-indexing the same file replaces instead of duplicating.
  mergeDocument(index, { fileId: "f1", name: "receipt.txt", storage: "drive", text: "new milk total $7" });
  assert.equal(index.documents.filter((d) => d.fileId === "f1").length, 1);
  assert.equal(index.chunks.filter((c) => c.doc === "f1").length, 1);
});

test("extractPdfText pulls Tj literals from an uncompressed stream", async () => {
  const pdf = [
    "%PDF-1.4",
    "1 0 obj << /Length 44 >> stream",
    "BT (Invoice total is 42 dollars) Tj ET",
    "endstream endobj",
    "%%EOF",
  ].join("\n");
  const text = await extractPdfText(new TextEncoder().encode(pdf).buffer);
  assert.match(text, /Invoice total is 42 dollars/);
});

test("scope helpers support incremental Drive consent", () => {
  const granted = "openid email https://www.googleapis.com/auth/drive.file";
  assert.equal(tokenHasScopes(granted, "https://www.googleapis.com/auth/drive.file"), true);
  assert.equal(tokenHasScopes(granted, "https://www.googleapis.com/auth/drive.readonly"), false);
  assert.match(unionScopes(granted, granted), /drive\.file/);
  assert.equal(unionScopes(granted, granted).split("drive.file").length - 1, 1);
});

test("searchVault answers from the local fallback index and says so", async () => {
  store.clear();
  const index = emptyIndex();
  mergeDocument(index, {
    fileId: "local-bill", name: "bill.txt", storage: "local",
    text: "Costco receipt total $121.33 for groceries and fuel.",
  });
  store.set("ease-local-vault-index-v1", JSON.stringify(index));

  const result = await searchVault("what was the Costco total");
  assert.equal(result.ok, true);
  assert.equal(result.storage, "local");
  assert.equal(result.hits[0].document, "bill.txt");
  assert.match(result.hits[0].excerpt, /\$121\.33/);
  assert.equal("terms" in result.hits[0], false);

  const status = await vaultStatus();
  assert.equal(status.storage, "local");
  assert.equal(status.documents.length, 1);
  assert.equal(status.googleConfigured, false);
});

test("searchVault with nothing indexed returns an honest reason, not guesses", async () => {
  store.clear();
  const result = await searchVault("anything");
  assert.equal(result.ok, false);
  assert.match(result.reason, /No documents are indexed/);
});

test("searchVault only returns documents from the selected scope folder", async () => {
  const { setDriveScope } = await import("../drive-vault.js");
  store.clear();
  const index = emptyIndex();
  mergeDocument(index, {
    fileId: "a1", name: "receipts.txt", storage: "drive", folderId: "folderA", folderName: "Receipts",
    text: "grocery milk eggs total 68 dollars",
  });
  mergeDocument(index, {
    fileId: "b1", name: "taxes.txt", storage: "drive", folderId: "folderB", folderName: "Taxes",
    text: "grocery milk deduction receipts total",
  });
  mergeDocument(index, {
    fileId: "local1", name: "note.txt", storage: "local",
    text: "grocery list milk",
  });
  store.set("ease-local-vault-index-v1", JSON.stringify(index));
  setDriveScope({ id: "folderA", name: "Receipts" });

  const result = await searchVault("grocery milk total");
  assert.equal(result.ok, true);
  assert.equal(result.scope.name, "Receipts");
  const names = result.hits.map((h) => h.document);
  assert.ok(!names.includes("taxes.txt"), "out-of-scope folder must never hit");
  assert.ok(names.includes("receipts.txt"));
  assert.equal(result.indexedDocuments, 2); // receipts.txt + local note.txt
});

test("computePending finds new/changed/deleted; snooze hides until modifiedTime changes", async () => {
  const { computePending, snoozePending, unsnoozedPending } = await import("../drive-vault.js");
  store.clear();
  const index = emptyIndex();
  mergeDocument(index, {
    fileId: "keep1", name: "a.txt", storage: "drive",
    sourceModified: "2026-01-01T00:00:00.000Z", sourceSize: "10", text: "alpha beta",
  });
  mergeDocument(index, {
    fileId: "gone1", name: "old.txt", storage: "drive",
    sourceModified: "2026-01-01T00:00:00.000Z", text: "old doc",
  });
  assert.equal(index.documents[0].sourceModified, "2026-01-01T00:00:00.000Z");

  const listing = [
    { id: "keep1", name: "a.txt", modifiedTime: "2026-01-02T00:00:00.000Z" },   // changed
    { id: "new1", name: "bill.pdf", modifiedTime: "2026-01-03T00:00:00.000Z" }, // new
    { id: "idx1", name: "_voiceatease_index.json", modifiedTime: "2026-01-04T00:00:00.000Z" }, // skipped
  ];
  const { pending, deleted } = computePending(listing, index);
  assert.deepEqual(pending.map((p) => [p.fileId, p.reason]), [["keep1", "changed"], ["new1", "new"]]);
  assert.deepEqual(deleted, ["gone1"]);

  snoozePending(pending);
  assert.equal(unsnoozedPending(pending).length, 0);
  const changedAgain = [{ fileId: "new1", name: "bill.pdf", modifiedTime: "2026-01-05T00:00:00.000Z", reason: "changed" }];
  assert.equal(unsnoozedPending(changedAgain).length, 1);
});

test("getValidToken fails fast without a prior token flow and serializes concurrent renewals", async () => {
  const { Auth, DRIVE_FILE_SCOPE } = await import("../auth.js");
  store.clear();
  Auth.setClientId("12345678901234567890.apps.googleusercontent.com");
  let gisCalls = 0;
  globalThis.google = {
    accounts: {
      oauth2: {
        initTokenClient: (cfg) => ({
          requestAccessToken: () => {
            gisCalls++;
            setTimeout(() => cfg.callback({ access_token: `tok-${gisCalls}`, expires_in: 3600, scope: cfg.scope }), 15);
          },
        }),
      },
    },
  };
  globalThis.window = {
    google: globalThis.google,
    _unused: {
      accounts: {
        oauth2: {
          initTokenClient: (cfg) => ({
            requestAccessToken: () => {
              gisCalls++;
              setTimeout(() => cfg.callback({ access_token: `tok-${gisCalls}`, expires_in: 3600, scope: cfg.scope }), 15);
            },
          }),
        },
      },
    },
  };
  try {
    // No prior token flow: silent renewal must NOT open a GIS popup.
    await assert.rejects(
      () => Auth.getValidToken({ scopes: DRIVE_FILE_SCOPE }),
      /Interactive Google sign-in required/,
    );
    assert.equal(gisCalls, 0);

    // Expired token exists: three concurrent renewals collapse into one GIS call.
    store.set("ease-gmail-session", JSON.stringify({
      accessToken: "old", expiresAt: Date.now() - 1000, scope: "openid email profile", email: "",
    }));
    const results = await Promise.all([
      Auth.getValidToken({ scopes: DRIVE_FILE_SCOPE }),
      Auth.getValidToken({ scopes: DRIVE_FILE_SCOPE }),
      Auth.getValidToken({ scopes: DRIVE_FILE_SCOPE }),
    ]);
    assert.equal(gisCalls, 1);
    assert.ok(results.every((t) => t === "tok-1"));
  } finally {
    delete globalThis.window;
    delete globalThis.google;
  }
});
