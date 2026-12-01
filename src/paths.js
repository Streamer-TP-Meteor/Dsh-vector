// 路径解析：把「这台机器怎么装」和「插件怎么工作」彻底分开。
//
// 背景：以前 config.js 里写死了这台开发机的东西（引擎目录、python、数据目录、模型目录
// 各写一处）。那样一来
// 发布版和开发版必须是两份不同的代码，每次升级都要手工"消毒"一遍——迟早出错。
//
// 现在所有"位置"都在这里推导，顺序是：
//   1. 环境变量（DSH_VECTOR_MEMORY_DIR / _CONFIG / _DATA）—— 测试和特殊安装用
//   2. 插件自带的 engine/（发布版布局）
//   3. 老位置 ~/.dsh/skills/vector-memory（开发机布局，向后兼容）
//   4. 系统约定（%LOCALAPPDATA% 等）
//
// 原则：**只有"猜不到的地方"才写死，猜得到的地方一律探测。** 具体路径仍然存在 config.json
// 里（那是每台机器自己的东西），这里只负责给第一次运行一个合理默认值。
//
// 配置文件的优先级和引擎目录**故意不同**（见 configPath）：引擎一旦随包分发，
// engineDir() 会从老 skill 目录切到 bundled；如果配置还跟着 engineDir() 走，
// 老机器上那份指向真实数据目录的 config.json 就会被静默"丢"掉，退回默认值重索引一遍。
// 所以配置按「环境变量 > 新用户目录 > 老 skill 目录 > engine 目录（模板兜底）」单独解析。
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const IS_WINDOWS = process.platform === 'win32'
/** 发布版布局：引擎随插件一起分发。 */
export const BUNDLED_ENGINE_DIR = join(PLUGIN_DIR, 'engine')
/** 开发机布局：引擎是独立安装的 skill 目录（历史路径，保留兼容）。 */
export const LEGACY_ENGINE_DIR = join(homedir(), '.dsh', 'skills', 'vector-memory')
/** 新布局的用户配置目录：与插件目录、引擎目录都解耦，升级/换版不丢配置。 */
export const USER_CONFIG_DIR = join(homedir(), '.dsh', 'vector-memory')

const hasEngine = (dir) => Boolean(dir) && existsSync(join(dir, 'vsearch.py'))

/** 引擎目录：环境变量 > 插件自带 > 老 skill 目录。 */
export function engineDir() {
  const override = process.env.DSH_VECTOR_MEMORY_DIR
  if (hasEngine(override)) return resolve(override)
  if (hasEngine(BUNDLED_ENGINE_DIR)) return BUNDLED_ENGINE_DIR
  if (hasEngine(LEGACY_ENGINE_DIR)) return LEGACY_ENGINE_DIR
  return BUNDLED_ENGINE_DIR
}

export function cliPath() {
  return join(engineDir(), 'vsearch.py')
}

/** 配置文件的候选位置（优先级从高到低），不含环境变量那一档。 */
export function configCandidates() {
  return [
    join(USER_CONFIG_DIR, 'config.json'), // 新用户目录：干净安装写在这里
    join(LEGACY_ENGINE_DIR, 'config.json'), // 老布局：现役机器必须继续读到
    join(BUNDLED_ENGINE_DIR, 'config.json'), // 手放一份就生效；正常不存在
    join(engineDir(), 'config.json'), // 模板兜底（engineDir 可能是 _DIR 指到别处的引擎）
  ]
}

/**
 * 引擎目录下的配置模板。首次运行把它复制到用户目录——模板里不含任何个人绝对路径。
 * 复制失败（只读安装、无权限）不抛错：返回目标路径，让调用方按默认值继续。
 */
function seedUserConfig() {
  const target = join(USER_CONFIG_DIR, 'config.json')
  const template = join(BUNDLED_ENGINE_DIR, 'config.template.json')
  try {
    if (existsSync(template) && !existsSync(target)) {
      mkdirSync(USER_CONFIG_DIR, { recursive: true })
      copyFileSync(template, target)
    }
  } catch {
    // 装不了就退到「文件不存在」的语义：readConfig 会用内置默认值
  }
  return target
}

/**
 * 老 skill 配置里的 data_dir → 写进新用户目录那份（只在新的还没设 data_dir 时）。
 *
 * 为什么需要：老机器升级后，新用户目录那份多半是按模板生成的（data_dir 为空），
 * 下一次用户改任何设置 → writeConfig 把「空 data_dir」+ 默认值整份落盘，
 * Python 侧就换了个数据目录，看着像"索引丢了"。所以第一次发现这种组合时，
 * 把老配置的 data_dir 抄过去（只抄这一项，其余键不动，也不动老文件）。
 * 独立判断，不依赖当前到底读的是哪一份。任何异常都不能影响读配置。
 */
function adoptLegacyDataDir() {
  const user = join(USER_CONFIG_DIR, 'config.json')
  const legacy = join(LEGACY_ENGINE_DIR, 'config.json')
  try {
    if (!existsSync(user) || !existsSync(legacy)) return
    const legacyCfg = JSON.parse(readFileSync(legacy, 'utf8'))
    const legacyData = typeof legacyCfg?.data_dir === 'string' ? legacyCfg.data_dir.trim() : ''
    if (!legacyData) return
    const userCfg = JSON.parse(readFileSync(user, 'utf8'))
    if (typeof userCfg?.data_dir === 'string' && userCfg.data_dir.trim()) return // 已设过，绝不覆盖
    if (!userCfg || typeof userCfg !== 'object' || Array.isArray(userCfg)) return
    userCfg.data_dir = legacyData
    writeFileSync(user, `${JSON.stringify(userCfg, null, 2)}\n`, 'utf8')
  } catch {
    // 读不懂、写不了都算"不需要迁移"
  }
}

/**
 * 配置路径：环境变量 > 新用户目录 > 老 skill 目录 > engine/config.json > 模板生成。
 * 都不存在时**先把模板写到新用户目录**再返回（否则 Python 引擎拿不到 --config 会自己乱猜）。
 */
export function configPath() {
  const override = process.env.DSH_VECTOR_MEMORY_CONFIG
  if (override) return resolve(override)
  adoptLegacyDataDir()
  for (const candidate of configCandidates()) if (existsSync(candidate)) return candidate
  return seedUserConfig()
}


export function engineAvailable() {
  return hasEngine(engineDir())
}

/**
 * 索引/缓存目录。几 MB 到几百 MB，属于"用户数据"，放系统用户目录而不是插件目录，
 * 这样插件升级/换版本不会把索引弄丢。
 */
export function defaultDataDir() {
  const override = process.env.DSH_VECTOR_MEMORY_DATA
  if (override) return resolve(override)
  if (IS_WINDOWS) {
    const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    return join(local, 'dsh-vector-memory')
  }
  return join(homedir(), '.local', 'share', 'dsh-vector-memory')
}

/** 插件目录下、或引擎目录下的 venv 解释器路径。 */
export function venvPython(root) {
  return IS_WINDOWS ? join(root, '.venv', 'Scripts', 'python.exe') : join(root, '.venv', 'bin', 'python')
}

/** 候选解释器，按优先级：插件 venv > 引擎 venv > PATH 上的 python/py。 */
export function pythonCandidates() {
  const list = []
  for (const root of [PLUGIN_DIR, engineDir()]) {
    const candidate = venvPython(root)
    if (!list.includes(candidate)) list.push(candidate)
  }
  if (IS_WINDOWS) list.push('py', 'python')
  else list.push('python3', 'python')
  return list
}

/** 第一个真实存在的候选（找不到就返回空串，交给调用方回退 PATH）。 */
export function firstExistingPython() {
  for (const candidate of pythonCandidates()) {
    if (candidate.includes('/') || candidate.includes('\\')) {
      if (existsSync(candidate)) return candidate
    } else {
      return candidate // PATH 上的名字没法用 existsSync 判断，直接交出去
    }
  }
  return ''
}
