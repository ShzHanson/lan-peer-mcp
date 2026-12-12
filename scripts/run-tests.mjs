#!/usr/bin/env node
// 测试入口：给测试套件一个私有的临时目录，跑完即删。
//
//   node scripts/run-tests.mjs [要传给 node --test 的参数…]
//     例：node scripts/run-tests.mjs test/panel.test.mjs
//     （npm test 不带参数 = 全量；npm test -- <参数> 与直接带参数等价）
//
// 为什么不叫 test.mjs：node --test 不带参数时按名字发现测试文件，命中清单里有
// **/test.{cjs,mjs,js}（官方文档口径）——任何目录下恰好叫 test.mjs 的文件都会被
// 当成测试文件执行。实测（Node 24.19.0）：本脚本若叫 scripts/test.mjs，裸跑
// node --test 会把它当测试文件跑一遍并计入总数（316 → 317+），脚本里再 spawn 的
// node --test 还会被嵌套发现、层数不定。所以叫 run-tests.mjs，一个发现 glob 都
// 不匹配（*.test.* / *-test.* / test-*.* / test.* / test/** 全对不上），裸跑
// node --test 保持原基线。npm test 走 package.json 里写死的路径，不受发现规则影响。
//
// 为什么要有这个脚本：测试用例各自用 os.tmpdir() 建临时状态目录，全量跑一遍会在系统
// 临时目录里撒下几十个 lan-peer-mcp-* 目录，日积月累（2026-12-12 已经积了 190 多个）。
// 与其改 28 个测试文件，不如把整个进程树的临时目录一次性挪走：这里在系统临时目录下
// mkdtemp 出一个私有目录，把它写进子进程的 TMP / TEMP / TMPDIR，测试进程（以及测试里
// 起的桩子进程——假的 CLI、假的 app-server——它们继承同一份 env）的 os.tmpdir() 就都
// 解析到私有目录里去了；整轮跑完（无论成败）整个目录一删，系统临时目录恢复原样。
//
// os.tmpdir() 在改写 TEMP / TMP / TMPDIR 后确实解析到私有目录——Windows 与 POSIX 的取值
// 顺序不同，两者都设才稳，实测（Node 24.19.0 / win32 10.0.26100）：
//   - Windows：取 TEMP，缺省再取 TMP；TMPDIR 完全被忽略。三者都设时由 TEMP 决定。
//     实测只设 TMPDIR 时子进程的 os.tmpdir() 仍是系统临时目录。
//   - POSIX：按 TMPDIR → TMP → TEMP → /tmp 的顺序取第一个存在的目录。
//   所以三个都设：Windows 由 TEMP 拍板，POSIX 由 TMPDIR 拍板，殊途同归。
//
// 纪律（两条）：
//   1. 退出码原样透传 node --test 的结果，本脚本自己的成败绝不改写它；
//   2. 清理失败（比如有残留子进程占着文件）只往 stderr 记一行不含路径的提示——
//      不抛错、不掩盖测试结果，仍按测试的退出码退出。
// 零依赖：只用 node 内置模块。没有任何用例依赖「两次运行之间临时文件还在」（基线连跑
// 两次结果一致），所以删得掉。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// 防递归保险（第二道，第一道是上面的文件名）：node:test 拉起的测试文件子进程都会带上
// NODE_TEST_CONTEXT。万一本脚本哪天被改回会命中发现规则的名字、或有人显式点名
// node --test scripts/run-tests.mjs，命中此标记就说明本脚本正在被测试运行器当测试文件
// 执行——此时再 spawn node --test 就是嵌套递归，直接退出（0，对运行器等于一条空过用例），
// 什么都不做。npm test / 直接 node scripts/run-tests.mjs 时这个变量不存在，照常工作。
if (process.env.NODE_TEST_CONTEXT) {
  process.exit(0);
}

const userArgs = process.argv.slice(2);

// 私有临时目录建在本进程的 os.tmpdir()（也就是真正的系统临时目录）之下，前缀带
// lan-peer-mcp-test-，和历史遗留的散落目录同族、一眼可辨，也便于万一漏删时人工清理。
const privateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lan-peer-mcp-test-"));

// 整份继承本进程的 env，只覆写三个临时目录变量；cwd 不动，测试文件相对路径照旧可用。
const env = { ...process.env, TMP: privateDir, TEMP: privateDir, TMPDIR: privateDir };

let result;
try {
  result = spawnSync(process.execPath, ["--test", ...userArgs], { stdio: "inherit", env });
} finally {
  try {
    // force 只豁免「目录已不存在」，不豁免 Windows 上 EBUSY/EPERM 这类被占用的失败，
    // 所以仍要 try/catch 兜底。
    fs.rmSync(privateDir, { recursive: true, force: true });
  } catch {
    console.error("lan-peer-mcp 测试提示：私有临时目录未能完全删除（可能有残留子进程占着文件），可稍后手动清理系统临时目录。");
  }
}

// 原样透传：正常结束 status 是退出码；spawn 本身失败或被信号杀死时 status 为 null，
// 按 1 处理（非零即失败，不给「假绿」留口子）。
process.exitCode = result?.status ?? 1;
