import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

test("変更・削除の直前に元の状態を控え、控えが取れなければ書き込まない", async (t) => {
  const homeDir = mkdtempSync(join(os.tmpdir(), "mf-full-backup-test-"));
  const homeMock = t.mock.method(os, "homedir", () => homeDir);
  syncBuiltinESMExports();
  t.after(() => {
    homeMock.mock.restore();
    syncBuiltinESMExports();
    rmSync(homeDir, { recursive: true, force: true });
  });

  const { createServer } = await import("../dist/server.js");
  const { putToken } = await import("../dist/tokens.js");
  putToken({
    label: "office", clientId: "mock-client", accessToken: "token", refreshToken: "refresh",
    expiresAt: Date.now() + 3600_000, scopes: "mfc/accounting/journal.write", officeCode: "1234-5678",
  });

  const journalId = "journal-1";
  const journal = { id: journalId, number: 7, branches: [{ debitor: { value: 1000 } }] };
  const rules = [{ id: "r1", content: "A" }, { id: "r2", content: "B" }, { id: "r3", content: "C" }];
  let failGet = false;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    requests.push(`${init.method} ${url.pathname}${url.search}`);
    if (init.method === "GET" && failGet) return Response.json({ error: "down" }, { status: 503 });
    switch (`${init.method} ${url.pathname}`) {
      case "GET /api/v3/journals/journal-1":
        return Response.json({ journal });
      case "PUT /api/v3/journals/journal-1":
        return Response.json({ journal: { ...journal, number: 8 } });
      case "DELETE /api/v3/journals/journal-1":
        return new Response(null, { status: 204 });
      case "DELETE /api/v3/vouchers":
        return new Response(null, { status: 204 });
      case "GET /api/v3/journal_rules": {
        const page = Number(url.searchParams.get("page"));
        return Response.json({ journal_rules: page === 1 ? rules.slice(0, 2) : rules.slice(2), metadata: { total_pages: 2 } });
      }
      case "DELETE /api/v3/journal_rules":
        return new Response(null, { status: 204 });
      default:
        assert.fail(`Unexpected HTTP request: ${init.method} ${url.href}`);
    }
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  const client = new Client({ name: "mock-test", version: "1" });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = (name, args) => client.callTool({ name: `mfc_ca_${name}`, arguments: args });
  const backupOf = (result) => {
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(readFileSync(result.content[1].text.replace(/^変更前の控え: /, ""), "utf8"));
  };

  // 仕訳の更新：GET → PUT、控えに変更前の仕訳
  let result = await call("putJournals", { id: journalId, journal: { transaction_date: "2026-12-01", branches: [] } });
  assert.equal(JSON.parse(result.content[0].text).journal.number, 8);
  let backup = backupOf(result);
  assert.equal(backup.operation, "putJournals");
  assert.deepEqual(backup.before, { journal });
  assert.equal(backup.office.officeCode, "1234-5678");
  assert.deepEqual(requests.splice(0), ["GET /api/v3/journals/journal-1", "PUT /api/v3/journals/journal-1"]);

  // 仕訳の削除
  backup = backupOf(await call("deleteJournals", { id: journalId }));
  assert.equal(backup.operation, "deleteJournals");
  assert.deepEqual(backup.before, { journal });
  assert.deepEqual(requests.splice(0), ["GET /api/v3/journals/journal-1", "DELETE /api/v3/journals/journal-1"]);

  // 証憑の解除：対象の仕訳を控える
  backup = backupOf(await call("deleteVouchers", { journal_id: journalId, voucher_file_id: "v1" }));
  assert.deepEqual(backup.target, { journal_id: journalId, voucher_file_id: "v1" });
  assert.deepEqual(backup.before, { journal });
  requests.splice(0);

  // 自動仕訳ルールの削除：全ページから対象だけ控える
  backup = backupOf(await call("deleteJournalRules", { ids: ["r1", "r3", "rX"] }));
  assert.deepEqual(backup.before, { journal_rules: [rules[0], rules[2]], missing_ids: ["rX"] });
  assert.deepEqual(requests.splice(0).map((r) => r.split("?")[0]),
    ["GET /api/v3/journal_rules", "GET /api/v3/journal_rules", "DELETE /api/v3/journal_rules"]);

  // 控えが取れないときは書き込まない
  failGet = true;
  const before = readdirSync(join(homeDir, ".mf-full-mcp", "backups"), { recursive: true }).length;
  result = await call("deleteJournals", { id: journalId });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /控えを取れなかったので、書き込みを止めました/);
  assert.deepEqual(requests.splice(0), ["GET /api/v3/journals/journal-1"]);
  assert.equal(readdirSync(join(homeDir, ".mf-full-mcp", "backups"), { recursive: true }).length, before);
});
