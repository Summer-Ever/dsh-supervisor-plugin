// 把 src/client.template.js + lib/supervisor-session.js 内联成浏览器可直接执行的
// 单文件 lib/client.js（宿主只按 exports["./client"] 提供一个经典脚本）。
// 用法：node scripts/build-client.mjs
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const MARK = '//@@SUPERVISOR_SESSION@@'
const templatePath = path.join(root, 'src', 'client.template.js')
const modulePath = path.join(root, 'lib', 'supervisor-session.js')
const outPath = path.join(root, 'lib', 'client.js')

const template = readFileSync(templatePath, 'utf8')
const moduleSource = readFileSync(modulePath, 'utf8')

const marks = template.split(MARK).length - 1
if (marks !== 1) throw new Error(`template must contain exactly one ${MARK} marker, found ${marks}`)
if (moduleSource.includes(MARK)) throw new Error('lib/supervisor-session.js must not contain the marker')

const output = template.replace(MARK, () => moduleSource.trimEnd())
writeFileSync(outPath, output)
console.log(`built ${path.relative(root, outPath)} (${output.length} chars, inlined ${moduleSource.trimEnd().length} chars)`)
