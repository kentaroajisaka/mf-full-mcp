import { mkdirSync, writeFileSync, chmodSync, renameSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { getActiveToken } from "./tokens.js";

/**
 * 帳簿・設定を変更・削除する直前に、対象の今の状態を GET してローカルに控える。
 * 控えが取れなければ書き込みはしない（呼び出し側に例外を投げる）。承認の手順は増やさない。
 *
 * 置き場所：MF_FULL_BACKUP_DIR、無ければ ~/.mf-full-mcp/backups/<YYYY-MM>/。
 * 実行しているユーザーの持ち物として、ディレクトリ 0700・ファイル 0600 で作る。自動では消さない。
 */
export function backupDir(): string {
  return process.env.MF_FULL_BACKUP_DIR || join(os.homedir(), ".mf-full-mcp", "backups");
}

export async function snapshotBeforeWrite(
  operation: string,
  target: Record<string, unknown>,
  read: () => Promise<unknown>
): Promise<string> {
  let before: unknown;
  try {
    before = await read();
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    throw new Error(`書き込みの前に元の状態の控えを取れなかったので、書き込みを止めました（${operation}）。\n${reason}`);
  }
  const token = getActiveToken();
  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const month = stamp.slice(0, 7);
  const office = (token?.officeCode ?? token?.label ?? "unknown").replace(/[^A-Za-z0-9_-]/g, "_");
  const dir = join(backupDir(), month);
  const file = join(dir, `${stamp}_${office}_${operation}_${process.pid}.json`);
  const record = {
    operation,
    at: now.toISOString(),
    office: { label: token?.label ?? null, officeCode: token?.officeCode ?? null, officeName: token?.officeName ?? null },
    target,
    before,
  };
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    throw new Error(`元の状態の控えを保存できなかったので、書き込みを止めました（${operation}・${dir}）。\n${reason}`);
  }
  return file;
}

/** GET の応答（JSON 文字列）を、控えに入れられる形にする。 */
export function parseOrText(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

/**
 * ツールの応答。API の応答は今までどおり1つめの content にそのまま入れ（JSON を読む呼び出し側を壊さない）、
 * 控えの場所は2つめの content に入れる。
 */
export function textWithBackup(payload: string, file: string) {
  return {
    content: [
      { type: "text" as const, text: payload },
      { type: "text" as const, text: `変更前の控え: ${file}` },
    ],
  };
}

/** 明細を ids で読む（API の上限 50 件ずつ）。 */
export async function readTransactionsByIds(
  call: (path: string, query: Record<string, unknown>) => Promise<string>,
  ids: string[]
): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    out.push(parseOrText(await call("/transactions", { ids: ids.slice(i, i + 50) })));
  }
  return out;
}
