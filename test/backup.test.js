import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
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
      case "PUT /api/v3/journal_rules":
        return new Response(null, { status: 204 });
      case "GET /api/v3/transactions":
        return Response.json({ transactions: url.searchParams.getAll("ids").map((id) => ({ id, journalizing_status: "none" })) });
      case "POST /api/v3/transactions/journalize":
        return Response.json({ journal: { id: "new" } });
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

  // 自動仕訳ルールの削除：全ページから対象だけ控える（per_page=200）
  backup = backupOf(await call("deleteJournalRules", { ids: ["r1", "r3"] }));
  assert.deepEqual(backup.before, { journal_rules: [rules[0], rules[2]] });
  let sent = requests.splice(0);
  assert.deepEqual(sent.map((r) => r.split("?")[0]),
    ["GET /api/v3/journal_rules", "GET /api/v3/journal_rules", "DELETE /api/v3/journal_rules"]);
  assert.match(sent[0], /per_page=200/);

  // 自動仕訳ルールの更新
  backup = backupOf(await call("putJournalRules", { journal_rules: [{ ...rules[1], journal_template: { branches: [] } }] }));
  assert.equal(backup.operation, "putJournalRules");
  assert.deepEqual(backup.before, { journal_rules: [rules[1]] });
  assert.equal(requests.splice(0).at(-1), "PUT /api/v3/journal_rules");

  // 控えにそろわないルールがあれば（読み直しても）書き込まない
  result = await call("putJournalRules", { journal_rules: [{ id: "rX", journal_template: { branches: [] } }] });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /控えに入らない自動仕訳ルール/);
  assert.equal(requests.splice(0).filter((r) => !r.startsWith("GET")).length, 0);

  // 明細の仕訳化：明細を控える
  backup = backupOf(await call("postTransactionJournalize", { transaction_id: "t1", account_id: "a1" }));
  assert.deepEqual(backup.before, [{ id: "t1", journalizing_status: "none" }]);
  requests.splice(0);

  // 並列に呼んでも控えが上書きされない
  const parallel = await Promise.all(Array.from({ length: 20 }, () => call("deleteJournals", { id: journalId })));
  const files = new Set(parallel.map((r) => r.content[1].text));
  assert.equal(files.size, 20);
  requests.splice(0);

  // 控えのフォルダは 0700
  const monthDir = readdirSync(join(homeDir, ".mf-full-mcp", "backups"))[0];
  assert.equal(statSync(join(homeDir, ".mf-full-mcp", "backups", monthDir)).mode & 0o777, 0o700);

  // 控えを保存できないときは書き込まない
  process.env.MF_FULL_BACKUP_DIR = join(homeDir, "readonly");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(process.env.MF_FULL_BACKUP_DIR, { mode: 0o500 });
  chmodSync(process.env.MF_FULL_BACKUP_DIR, 0o500);
  if (process.getuid?.() !== 0) {
    result = await call("deleteJournals", { id: journalId });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /控えを保存できなかったので、書き込みを止めました/);
    assert.deepEqual(requests.splice(0), ["GET /api/v3/journals/journal-1"]);
  }
  delete process.env.MF_FULL_BACKUP_DIR;

  // 控えが取れないときは書き込まない
  failGet = true;
  const before = readdirSync(join(homeDir, ".mf-full-mcp", "backups"), { recursive: true }).length;
  result = await call("deleteJournals", { id: journalId });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /控えを取れなかったので、書き込みを止めました/);
  assert.deepEqual(requests.splice(0), ["GET /api/v3/journals/journal-1"]);
  assert.equal(readdirSync(join(homeDir, ".mf-full-mcp", "backups"), { recursive: true }).length, before);
});
