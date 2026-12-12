// M13 D 波：一次性配对码「跨进程可验」的验收用例。
// 背景：同一状态目录会被同一实例的多个进程共用（每个聊天会话各起一个本服务进程），但入站
// HTTP（包括 POST /v1/pair）只由持端口的那个进程处理 —— 签发码的若是另一个进程，它内存里
// 的活码对方根本看不见，配对从「非拥有者会话」发起必然 no-code/mismatch。
// 判定点：issue 把活码记录写进 <stateDir>/pair-code.json（0600、tmp+rename 原子写，只存
// sha256，明文码永不落盘），redeem/peek 以盘上记录为准（内存只是本进程缓存）；M5.2 的烧录
// 持久化照旧握否决权。两个 createPairCodeStore 指向同一个 stateDir，代表同一实例的两个进程。
// 覆盖：① 跨进程签发/兑换 + 烧录后 peek 不再 live；② 错码 mismatch / 未签发 no-code；
// ③ 过期 expired + 惰性清理；④ 连签两次只有后一枚活；⑤ 明文不落盘 + 0600；
// ⑥ 活码文件损坏按「没有记录」处理；⑦ 重启语义保持（新实例能兑、兑过再重启回 used）；
// ⑧ 写盘失败不影响签发、本进程内照常可兑。

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PAIR_CODE_FILE_NAME, createPairCodeStore } from "../lib/pair-store.mjs";
import { tokenFingerprint } from "../lib/resource-token.mjs";

const isWindows = process.platform === "win32";

function tempDir(label) {
  return path.join(os.tmpdir(), "lan-peer-mcp-m13-" + label + "-" + randomUUID());
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover tmp dir is harmless */
  }
}

function liveFile(stateDir) {
  return path.join(stateDir, PAIR_CODE_FILE_NAME);
}

/** stateDir 里所有普通文件的绝对路径（递归），供「明文不落盘」逐文件扫描。 */
function allFiles(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? allFiles(full) : [full];
    });
}

test("① A 签发（带组）→ B 兑换成功并交回组；之后 A、B 再兑都是 used，peek 不再报 live", () => {
  const stateDir = tempDir("shared-1");
  try {
    const a = createPairCodeStore({ stateDir });
    const b = createPairCodeStore({ stateDir });
    const minted = a.issue({ workGroupId: "wg-shared-1" });

    // B（内存里什么都没有）按盘上记录看到这枚活码
    assert.deepEqual(b.peek(), { expiresAt: minted.expiresAt, used: false, live: true });

    // 盘上记录的格式：字段固定、只存哈希、组随码走、LF 行尾
    const raw = fs.readFileSync(liveFile(stateDir), "utf8");
    const record = JSON.parse(raw);
    assert.deepEqual(Object.keys(record).sort(), ["expiresAt", "issuedAt", "tokenHash", "version", "workGroupId"]);
    assert.equal(record.version, 1);
    assert.equal(record.tokenHash, tokenFingerprint(minted.code));
    assert.equal(record.workGroupId, "wg-shared-1");
    assert.equal(raw.includes(minted.code), false, "原码绝不落盘");
    assert.equal(raw.includes("\r"), false, "LF 行尾");

    // B 兑成功：交回码上带的组；成功即删活码文件并烧录
    assert.deepEqual(b.redeem(minted.code), { ok: true, workGroupId: "wg-shared-1" });
    assert.equal(fs.existsSync(liveFile(stateDir)), false, "首兑成功即删活码文件");

    // A、B 各自再兑同码都是 used；两边的 peek 都不再报 live
    assert.deepEqual(a.redeem(minted.code), { ok: false, reason: "used" });
    assert.deepEqual(b.redeem(minted.code), { ok: false, reason: "used" });
    assert.equal(a.peek()?.live ?? false, false, "A 烧录后不再报 live");
    assert.equal(b.peek()?.live ?? false, false, "B 烧录后不再报 live");
  } finally {
    removeDir(stateDir);
  }
});

test("② 错的码 mismatch、没签发过 no-code、形状不对直接 mismatch（判定不依赖内存）", () => {
  const stateDir = tempDir("shared-2");
  try {
    const a = createPairCodeStore({ stateDir });
    const b = createPairCodeStore({ stateDir });

    // 形状不对：直接 mismatch，什么盘都不用读
    assert.deepEqual(b.redeem("12ab"), { ok: false, reason: "mismatch" });

    // 没签发过就兑：盘上既无活码记录也无烧录，内存也没有 → no-code
    assert.deepEqual(b.redeem("000000"), { ok: false, reason: "no-code" });

    const minted = a.issue();
    const wrong = minted.code === "000000" ? "111111" : "000000";
    // B 内存里没有码：错码命中盘上活码记录但哈希对不上 → mismatch
    assert.deepEqual(b.redeem(wrong), { ok: false, reason: "mismatch" });
  } finally {
    removeDir(stateDir);
  }
});

test("③ 过期：now 推进超过 TTL → expired，且惰性清理后活码文件消失", () => {
  const stateDir = tempDir("shared-3");
  let t = 1_700_000_000_000;
  try {
    const a = createPairCodeStore({ stateDir, now: () => t });
    const minted = a.issue({ ttl: 1_000 });
    assert.equal(fs.existsSync(liveFile(stateDir)), true);

    t += 5_000; // 拨过 expiresAt
    const b = createPairCodeStore({ stateDir, now: () => t });
    assert.deepEqual(b.redeem(minted.code), { ok: false, reason: "expired" }, "盘上记录过期 → expired");
    assert.equal(fs.existsSync(liveFile(stateDir)), false, "过期的活码文件被顺手删掉");
    // 已删就不再复活：再兑按「没有记录」处理（B 内存里本来就没有码）
    assert.deepEqual(b.redeem(minted.code), { ok: false, reason: "no-code" });
  } finally {
    removeDir(stateDir);
  }
});

test("④ 连签两次：盘上记录被覆盖，只有后一枚是活的，前一枚 → mismatch", () => {
  const stateDir = tempDir("shared-4");
  try {
    let n = 0;
    const a = createPairCodeStore({
      stateDir,
      mint: () => String((n += 1) * 111_111 % 1_000_000).padStart(6, "0"),
    });
    const b = createPairCodeStore({ stateDir });
    const first = a.issue();
    const second = a.issue();
    assert.equal(first.code, "111111");
    assert.equal(second.code, "222222");

    // B 按盘上记录只认后一枚；peek 也指向后一枚
    assert.equal(b.peek().expiresAt, second.expiresAt);
    assert.deepEqual(b.redeem(first.code), { ok: false, reason: "mismatch" }, "前一枚已被覆盖 → mismatch");
    assert.deepEqual(b.redeem(second.code), { ok: true, workGroupId: null }, "后一枚照常首兑");

    // 兑过之后，A 内存里那枚旧码也兑不动（烧录文件 + 活码文件都没了，退回内存口径）
    assert.deepEqual(a.redeem(first.code), { ok: false, reason: "mismatch" });
  } finally {
    removeDir(stateDir);
  }
});

test("⑤ 明文码绝不落盘：整个 stateDir 逐文件扫描不含原码；文件 0600（非 Windows）", () => {
  const stateDir = tempDir("shared-5");
  try {
    // 选一枚哈希里不会碰巧出现自身数字串的码，避免 sha256 的假阳性
    const code = ["013424", "550135", "204860", "777001"].find((c) => !tokenFingerprint(c).includes(c));
    assert.ok(code, "候选码里应有哈希不撞自身的");
    const a = createPairCodeStore({ stateDir, mint: () => code });
    a.issue();

    assert.equal(fs.readdirSync(stateDir).some((name) => name.includes(code)), false, "文件名不含明文码");
    for (const file of allFiles(stateDir)) {
      assert.equal(fs.readFileSync(file, "utf8").includes(code), false, "原码不得出现在任何盘上文件");
    }
    if (!isWindows) assert.equal(fs.statSync(liveFile(stateDir)).mode & 0o777, 0o600);
  } finally {
    removeDir(stateDir);
  }
});

test("⑥ 活码文件损坏：按「没有记录」处理 → no-code，不抛错，损坏文件被顺手删掉", () => {
  const stateDir = tempDir("shared-6");
  try {
    const a = createPairCodeStore({ stateDir, mint: () => "808081" });
    a.issue();
    fs.writeFileSync(liveFile(stateDir), "not-json{{{", "utf8"); // 模拟盘上文件损坏

    const b = createPairCodeStore({ stateDir });
    assert.doesNotThrow(() => b.redeem("808081"));
    assert.deepEqual(b.redeem("808081"), { ok: false, reason: "no-code" });
    assert.equal(fs.existsSync(liveFile(stateDir)), false, "损坏文件被惰性清理");
  } finally {
    removeDir(stateDir);
  }
});

test("⑦ 重启语义保持：A 签发后退场，C 能兑成功；C 兑过后，重启的 D 回 used", () => {
  const stateDir = tempDir("shared-7");
  try {
    const a = createPairCodeStore({ stateDir, mint: () => "901014" });
    const { code } = a.issue();
    // A 不再引用（进程退场）；C 是同 stateDir 的新进程，靠盘上活码记录认得这枚码
    const c = createPairCodeStore({ stateDir });
    assert.deepEqual(c.redeem(code), { ok: true, workGroupId: null });

    // C 也退场；D 是再之后的新进程：烧录持久化让同码回 used（与新流程并存）
    const d = createPairCodeStore({ stateDir });
    assert.deepEqual(d.redeem(code), { ok: false, reason: "used" });
    assert.deepEqual(d.peek(), null, "D 手里没有活码");
  } finally {
    removeDir(stateDir);
  }
});

test("⑧ 写盘失败不影响签发：issue 不抛错（记一行、不含码/路径），本进程内照常可兑", () => {
  const stateDir = tempDir("shared-8");
  fs.mkdirSync(stateDir, { recursive: true });
  // 把 pair-code.json 的位置造成一个目录：任何写入都进不去，writeJson0600 必失败
  fs.mkdirSync(liveFile(stateDir));
  try {
    const logs = [];
    const store = createPairCodeStore({ stateDir, log: (line) => logs.push(line) });
    let minted;
    assert.doesNotThrow(() => {
      minted = store.issue();
    }, "写盘失败不得让 issue 抛错");
    assert.equal(typeof minted.code, "string");
    assert.equal(logs.length >= 1, true, "写盘失败记了一行日志");
    const joined = logs.join("\n");
    assert.equal(joined.includes(minted.code), false, "日志不含明文码");
    assert.equal(joined.includes(stateDir), false, "日志不含路径");

    // 本进程内退回内存路径，照常首兑成功
    assert.equal(store.redeem(minted.code).ok, true);
  } finally {
    removeDir(stateDir);
  }
});
