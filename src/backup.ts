import { mkdirSync, writeFileSync, chmodSync, renameSync, unlinkSync, openSync, fsyncSync, closeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { join } from "node:path";
import { getActiveToken, getToken } from "./tokens.js";

/**
 * 帳簿・設定を変更・削除する直前に、対象の今の状態を GET してローカルに控える。
 * 控えが取れなければ書き込みはしない（呼び出し側に例外を投げる）。承認の手順は増やさない。
 * 控えは記録であって、自動で元に戻す仕組みではない（証憑ファイルの中身は入らない）。
 *
 * 置き場所：MF_FULL_BACKUP_DIR、無ければ ~/.mf-full-mcp/backups/<YYYY-MM>/。
 * 実行しているユーザーの持ち物として、ディレクトリ 0700・ファイル 0600 で作る。自動では消さない。
 */
export function backupDir(): string {
  return process.env.MF_FULL_BACKUP_DIR || join(os.homedir(), ".mf-full-mcp", "backups");
}

/**
 * このツール呼び出しで使う事業者（トークンのラベル）を1回だけ決める。
 * GET・控え・書き込みに同じラベルを渡し、途中で use_office や別プロセスの認証があっても事業者がずれないようにする。
 */
export function pinOffice(): string {
  const token = getActiveToken();
  if (!token) {
    throw new Error("認証がありません。authenticate ツールで MF に認証してください。");
  }
  return token.label;
}

export async function snapshotBeforeWrite(
  operation: string,
  target: Record<string, unknown>,
  read: () => Promise<unknown>,
  label: string
): Promise<string> {
  let before: unknown;
  try {
    before = await read();
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    throw new Error(`書き込みの前に元の状態の控えを取れなかったので、書き込みを止めました（${operation}）。\n${reason}`);
  }
  const token = getToken(label);
  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const month = stamp.slice(0, 7);
  const office = (token?.officeCode ?? label ?? "unknown").replace(/[^A-Za-z0-9_-]/g, "_");
  const dir = join(backupDir(), month);
  // 同じミリ秒・同じ操作の並列呼び出しでも重ならないよう、乱数を足して「無ければ作る」で書く。
  const file = join(dir, `${stamp}_${office}_${operation}_${process.pid}_${randomUUID().slice(0, 8)}.json`);
  const record = {
    operation,
    at: now.toISOString(),
    office: { label, officeCode: token?.officeCode ?? null, officeName: token?.officeName ?? null },
    target,
    before,
  };
  const tmp = `${file}.tmp`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    const fd = openSync(tmp, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* noop */
    }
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

/** ID の比較用（エンコードの違いを吸収する）。 */
export function sameId(a: string): string {
  try {
    return decodeURIComponent(a);
  } catch {
    return a;
  }
}

/**
 * 明細を ids で読む。要求した ID が全部そろわなければ例外（書き込みを止める）。
 * まず50件ずつ、欠けた分は10件ずつ読み直す。
 */
export async function readTransactionsByIds(
  call: (path: string, query: Record<string, unknown>) => Promise<string>,
  ids: string[]
): Promise<unknown[]> {
  const found = new Map<string, unknown>();
  const fetchChunk = async (chunk: string[]) => {
    const body = JSON.parse(await call("/transactions", { ids: chunk }));
    for (const t of body.transactions ?? []) found.set(sameId(String(t.id)), t);
  };
  for (let i = 0; i < ids.length; i += 50) await fetchChunk(ids.slice(i, i + 50));
  let missing = ids.filter((id) => !found.has(sameId(id)));
  for (let i = 0; i < missing.length; i += 10) await fetchChunk(missing.slice(i, i + 10));
  missing = ids.filter((id) => !found.has(sameId(id)));
  if (missing.length) {
    throw new Error(`控えに入らない明細があります（${missing.length}件: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " ほか" : ""}）`);
  }
  return ids.map((id) => found.get(sameId(id)));
}
