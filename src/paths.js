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
/** 历史静态导出（兼容旧导入）；运行期请调用 legacyEngineDir()/userConfigDir()。 */
export let LEGACY_ENGINE_DIR = join(homedir(), '.dsh', 'skills', 'vector-memory')
/** 历史静态导出（兼容旧导入）；运行期请调用 userConfigDir()。 */
export let USER_CONFIG_DIR = join(homedir(), '.dsh', 'vector-memory')

function explicitDshHome() {
  const value = (process.env.DSH_HOME || '').trim()
  return value ? resolve(value) : ''
}

/** 只在 DSH_HOME 指向非默认位置时启用隔离；指回 ~/.dsh 等同于旧默认布局。 */
function customDshHome() {
  const explicit = explicitDshHome()
  if (!explicit) return ''
  const normal = resolve(join(homedir(), '.dsh'))
  return (IS_WINDOWS ? explicit.toLowerCase() === normal.toLowerCase() : explicit === normal) ? '' : explicit
}

/**
 * DSH 用户根目录：显式非空 DSH_HOME 时用它，否则保持历史 ~/.dsh。
 * 每次调用都读环境变量，运行期改 DSH_HOME 也能生效。
 */
export function dshHomeDir() {
  const explicit = explicitDshHome()
  return explicit || join(homedir(), '.dsh')
}

/** 新布局的用户配置目录：与插件目录、引擎目录都解耦，升级/换版不丢配置。 */
export function userConfigDir() {
  const dir = join(dshHomeDir(), 'vector-memory')
  USER_CONFIG_DIR = dir // 同步历史导出（ESM live binding），新代码请直接调用本函数
  return dir
}

/** 老 skill 目录（历史安装布局）；仅未设置 DSH_HOME 时参与候选与迁移。 */
export function legacyEngineDir() {
  const dir = join(homedir(), '.dsh', 'skills', 'vector-memory')
  LEGACY_ENGINE_DIR = dir
  return dir
}

const hasEngine = (dir) => Boolean(dir) && existsSync(join(dir, 'vsearch.py'))

/** 引擎目录：环境变量 > 插件自带 > 老 skill 目录。 */
export function engineDir() {
  const override = process.env.DSH_VECTOR_MEMORY_DIR
  if (hasEngine(override)) return resolve(override)
  if (hasEngine(BUNDLED_ENGINE_DIR)) return BUNDLED_ENGINE_DIR
  if (!customDshHome()) {
    const legacy = legacyEngineDir()
    if (hasEngine(legacy)) return legacy
  }
  return BUNDLED_ENGINE_DIR
}

export function cliPath() {
  return join(engineDir(), 'vsearch.py')
}

/** 配置文件的候选位置（优先级从高到低），不含环境变量那一档。 */
export function configCandidates() {
  const userCfg = join(userConfigDir(), 'config.json') // 新用户目录：干净安装写在这里
  // 自定义 DSH_HOME 是隔离边界：不回落读取真实用户 ~/.dsh 的 legacy/引擎配置，
  // 配置固定落在 <DSH_HOME>/vector-memory/；首次运行从 bundled 模板生成。
  // 若 DSH_HOME 就是默认 ~/.dsh，则仍是同一套旧目录，继续兼容 legacy 候选与迁移。
  if (customDshHome()) return [userCfg]
  const legacy = legacyEngineDir()
  return [
    userCfg,
    join(legacy, 'config.json'), // 老布局：现役机器（未设 DSH_HOME）必须继续读到
    join(BUNDLED_ENGINE_DIR, 'config.json'), // 手放一份就生效；正常不存在
    join(engineDir(), 'config.json'), // 模板兜底（engineDir 可能是 _DIR 指到别处的引擎）
  ]
}

/**
 * 引擎目录下的配置模板。首次运行把它复制到用户目录——模板里不含任何个人绝对路径。
 * 复制失败（只读安装、无权限）不抛错：返回目标路径，让调用方按默认值继续。
 */
function seedUserConfig() {
  const dir = userConfigDir()
  const target = join(dir, 'config.json')
  const template = join(BUNDLED_ENGINE_DIR, 'config.template.json')
  try {
    if (existsSync(template) && !existsSync(target)) {
      mkdirSync(dir, { recursive: true })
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
  // 自定义 DSH_HOME 是隔离边界：不读真实 ~/.dsh 的旧配置，也不把旧 data_dir 抄进来。
  // DSH_HOME 等于默认 ~/.dsh 时保持旧迁移行为，不破坏升级前的配置接续。
  if (customDshHome()) return
  const user = join(userConfigDir(), 'config.json')
  const legacy = join(legacyEngineDir(), 'config.json')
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

// readConfig() 读到的内存对象与实际配置文件的关联。WeakMap 不进 JSON、不参与写盘；
// runCli 必须优先使用它，避免调用方 cfg 被全局 env/configPath() 覆盖。
const CONFIG_PATHS = new WeakMap()

export function rememberConfigPath(cfg, filePath) {
  if (cfg && typeof cfg === 'object' && filePath) CONFIG_PATHS.set(cfg, resolve(String(filePath)))
  return cfg
}

/**
 * 返回这个 cfg 明确对应的配置文件路径。
 * 优先级：显式 configPath / __configPath / __config_path / config_path 字段 > readConfig 注册的 WeakMap。
 * 纯内存 cfg 没有文件时返回 null，由 engine.js 的 resolveCliConfig 写一次性临时配置；
 * 不在这里回落到全局 configPath()，否则自定义 cfg 会被全局配置静默覆盖。
 */
export function configPathFor(cfg) {
  const explicit = cfg && typeof cfg === 'object'
    ? (cfg.__configPath || cfg.__config_path || cfg.config_path || cfg.configPath)
    : null
  if (typeof explicit === 'string' && explicit.trim()) return resolve(explicit.trim())
  const remembered = cfg && typeof cfg === 'object' ? CONFIG_PATHS.get(cfg) : null
  return remembered || null // 文件刚被删时仍交回原路径，让 CLI 明确报错而不是串到另一份配置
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
  // 显式 DSH_HOME 是 profile 隔离边界：默认数据目录（含索引、token、会话归档）
  // 必须落在 <DSH_HOME>/vector-memory/data，不能回落到真实用户 LOCALAPPDATA/~/.local。
  const custom = customDshHome()
  if (custom) return join(custom, 'vector-memory', 'data')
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
