#!/usr/bin/env node
// 构建：按 MODULES 顺序把 src 片段拼成单文件用户脚本。零依赖。
// 同时导出 buildOutput()，测试用它断言产物与源码完全一致。
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const outFile = join(root, 'dist', '智阅批改助手.user.js');

// 版本号只认 version.json：banner、README、测试都用它，避免三处各写一遍。
export const VERSION = JSON.parse(readFileSync(join(root, 'version.json'), 'utf8')).version;

export const MODULES = [
  'src/adapters/zhixue.ts',
  'src/adapters/zhixue-hook.ts',
  'src/adapters/zhixue-jump.ts',
  'src/adapters/jiukexing.ts',
  'src/infra/storage.ts',
  'src/config.ts',
  'src/core/rubric-library.ts',
  'src/core/cache.ts',
  'src/core/submit.ts',
  'src/core/export.ts',
  'src/core/score-edit.ts',
  'src/infra/platforms.ts',
  'src/infra/api.ts',
  'src/core/ota.ts',
  'src/infra/image.ts',
  'src/core/prompt.ts',
  'src/core/rubric-generator.ts',
  'src/core/parse.ts',
  'src/core/pipeline.ts',
  'src/infra/rate-limit.ts',
  'src/ui/styles.ts',
  'src/ui/panel.ts',
  'src/ui/history.ts',
  'src/ui/settings.ts',
  'src/main.ts',
];

const BANNER = `// ==UserScript==
// @name         智阅批改助手
// @namespace    zygr.local.grader
// @version      ${VERSION}
// @description  智学网 / 九科星阅卷辅助：读取作答图并结合配置的评分标准进行多模态直评，支持历史导出。
// @match        *://www.zhixue.com/*
// @match        *://zhixue.com/*
// @match        *://*.zhixue.com/*
// @match        *://marking.jkxjxw.com/*
// @match        *://jxp.jkxjxw.com/exam-marking/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      zhixue-sc.oss-cn-hangzhou.aliyuncs.com
// @connect      *
// @run-at       document-idle
// @noframes
// ==/UserScript==`;

// 拼接产物：纯函数，不读写磁盘，便于测试与 dist 逐字比对。
export function buildOutput() {
  const parts = MODULES.map((rel) => {
    const code = readFileSync(join(root, rel), 'utf8')
      .replace(/\r\n/g, '\n')
      .replace(/\n$/, '');
    return code;
  });
  return [
    BANNER,
    '"use strict";',
    '(() => {',
    `var ZYGR_VERSION = ${JSON.stringify(VERSION)};`,
    ...parts,
    '})();',
    '',
  ].join('\n');
}

export function buildAndWrite() {
  const output = buildOutput();
  mkdirSync(join(root, 'dist'), { recursive: true });
  writeFileSync(outFile, output, 'utf8');
  console.log(`built ${outFile} (${(Buffer.byteLength(output, 'utf8') / 1024).toFixed(1)} KB)`);
  return output;
}

// 列出来源目录下所有 .ts：MODULES 是手写清单，漏登记会让产物静默丢掉整个模块。
export function listSourceModules(dir = join(root, 'src')) {
  const out = [];
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, item.name);
    if (item.isDirectory()) out.push(...listSourceModules(full));
    else if (item.name.endsWith('.ts')) out.push(relative(root, full).split(sep).join('/'));
  }
  return out.sort();
}
// 两类结构性错误必须在这里挡住：漏登记的模块、以及产物语法错误（测试不执行 main/panel/settings 等文件）。
export function checkSources() {
  const missing = listSourceModules().filter((rel) => !MODULES.includes(rel));
  if (missing.length > 0) {
    console.error(`\u4EE5\u4E0B\u6A21\u5757\u6CA1\u6709\u767B\u8BB0\u5230 MODULES\uFF0C\u4EA7\u7269\u4F1A\u9759\u9ED8\u4E22\u6389\u5B83\u4EEC\uFF1A\n  ${missing.join('\n  ')}`);
    return false;
  }
  try {
    new Function(buildOutput());
  } catch (error) {
    console.error(`\u4EA7\u7269\u8BED\u6CD5\u6821\u9A8C\u5931\u8D25\uFF1A${error instanceof Error ? error.message : error}`);
    return false;
  }
  return true;
}
// 只校验不写盘：CI / pre-commit 用它挡住「改了源码忘记重建 dist」。
export function checkBuild() {
  if (!checkSources()) return false;
  const output = buildOutput();
  const current = existsSync(outFile) ? readFileSync(outFile, 'utf8') : "";
  if (current === output) {
    console.log("dist \u4E0E\u6E90\u7801\u4E00\u81F4");
    return true;
  }
  console.error("dist \u4E0E\u6E90\u7801\u4E0D\u4E00\u81F4\uFF1A\u8BF7\u5148\u8FD0\u884C node build.mjs \u91CD\u65B0\u6784\u5EFA");
  return false;
}

// 只有直接执行时才写盘：测试 import 本模块不应产生副作用。
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.includes("--check")) {
    if (!checkBuild()) process.exit(1);
  } else {
    buildAndWrite();
  }
}
