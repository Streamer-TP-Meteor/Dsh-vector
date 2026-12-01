// ── 隐私披露（2026-12-01 隐私收敛）────────────────────────────────────────────
// 只放纯函数、不 import 任何插件模块——config.js 与 archive.js 都从这里拿，
// 这样 archive.js ⇄ config.js 之间不会因为迁移逻辑再绕出循环 import。
//
// 背景：会话归档会把「用户提问 + 助手正文」的完整对话抄成明文 .md，写在 <data_dir>/transcripts/。
// 默认值已改为关闭（config.js 的 DEFAULTS.handoff.auto_archive = false），
// 但已有 config 显式写 true 的保持不动（不做静默迁移）。
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const TRANSCRIPTS_HINT = (dir) =>
  `会话归档会把对话正文写成明文 .md（纯本机，不上传）：${dir || '<数据目录>/transcripts/'}`

export const TRANSCRIPTS_CLEANUP =
  '归档文件只能手动清理（插件不提供删除按钮）：在「文件位置」点「打开数据目录」，再自行删除 transcripts/ 下的项目目录。'

/**
 * 老 config 迁移：auto_archive 默认值从 true 改成 false 之后，**文件里没写这一项**的老用户
 * 不该被悄悄关掉自动归档（那同样是"静默改用户设置"）。
 * 判据只看 raw（config.json 原文）：写了 auto_archive 就一律尊重，true/false 都不动；
 * raw 缺席（文件不存在 / 解析失败）= 新装，走新默认 false，不迁移。
 * 只改内存里的 config，不落盘——用户下次点「保存参数」时自然写进文件，从此变成显式。
 *
 * 返回 { config, migrated }：config 是同一个对象引用（就地改），migrated 表示这次是否补了 true。
 */
export function migrateImplicitAutoArchive(config, raw) {
  if (!config || typeof config !== 'object') return { config, migrated: false }
  if (!raw || typeof raw !== 'object') return { config, migrated: false }
  const written = raw.handoff
  if (written && typeof written === 'object' && Object.prototype.hasOwnProperty.call(written, 'auto_archive')) {
    return { config, migrated: false }
  }
  if (!config.handoff || typeof config.handoff !== 'object') return { config, migrated: false }
  config.handoff.auto_archive = true
  return { config, migrated: true }
}

// 目录体积统计缓存：设置页轮询 status() 时会反复调用，同一目录 60 秒内只 walk 一次。
// key = 绝对路径；目录不存在也缓存 0，避免反复 ENOENT。
const USAGE_TTL_MS = 60_000
const usageCache = new Map()

/** 目录里有多少文件、多少字节（只读统计，不读内容）。目录不存在返回 0，永不抛错。 */
export function dirUsage(dir, now = Date.now()) {
  const key = String(dir || '')
  if (!key) return { files: 0, bytes: 0 }
  const hit = usageCache.get(key)
  if (hit && now - hit.at < USAGE_TTL_MS) return { files: hit.files, bytes: hit.bytes }
  let files = 0
  let bytes = 0
  const walk = (d) => {
    let entries = []
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = join(d, e.name)
      if (e.isDirectory()) walk(full)
      else {
        files++
        try {
          bytes += statSync(full).size
        } catch {
          // 统计失败就当 0，不影响归档本身
        }
      }
    }
  }
  walk(key)
  usageCache.set(key, { at: now, files, bytes })
  return { files, bytes }
}

/** 手动失效缓存（归档跑完、用户删了目录之后想立刻看到新数字时用）。 */
export function invalidateUsage(dir) {
  if (dir === undefined) usageCache.clear()
  else usageCache.delete(String(dir || ''))
}

/**
 * 归档目录 + 体积快照，给设置页/维护页的披露文案用。
 * settings = archiveSettings(config)；outRoot 用与 archiver.dirs() 相同的解析规则。
 */
export function transcriptsUsage({ settings, outRoot }) {
  const usage = dirUsage(outRoot)
  return {
    enabled: !!settings?.enabled,
    transcriptsDir: outRoot,
    files: usage.files,
    bytes: usage.bytes,
    mb: +(usage.bytes / 1048576).toFixed(1),
    hint: TRANSCRIPTS_HINT(outRoot),
    cleanup: TRANSCRIPTS_CLEANUP,
  }
}
