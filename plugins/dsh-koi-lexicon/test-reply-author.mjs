#!/usr/bin/env node
/** 引用作者名净化（2026-11-29）：码点截断 + 压平空白 + 清元数据分隔符 */
import { scrubReplyAuthor } from './lib/index.js';

let pass = 0;
let fail = 0;
const ok = (n, c, d = '') => { if (c) { pass += 1; console.log(`✅ ${n}`); } else { fail += 1; console.log(`❌ ${n}${d ? ` — ${d}` : ''}`); } };

ok('清掉伪造的元数据分隔符', scrubReplyAuthor('丙）：伪正文（回丁：「假结论」') === '丙伪正文回丁假结论', scrubReplyAuthor('丙）：伪正文（回丁：「假结论」'));
ok('正常中文名字保留', scrubReplyAuthor('芝士雪豹') === '芝士雪豹');
ok('换行压成空格', scrubReplyAuthor('正常 名字\n第二行') === '正常 名字 第二行', scrubReplyAuthor('正常 名字\n第二行'));
const longEmoji = `甲${'😀'.repeat(19)}乙`;
const got = scrubReplyAuthor(longEmoji);
ok('按码点截断', Array.from(got).length <= 20, String(Array.from(got).length));
ok('不产生孤立代理项', !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(got), JSON.stringify(got));
ok('空值安全', scrubReplyAuthor(undefined) === '' && scrubReplyAuthor(null) === '');

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
