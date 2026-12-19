/**
 * 手机 → 手环 题库同步（interconnect 分片接收）
 *
 * 协议（手机端每条消息是一个 UTF-8 JSON 对象）：
 *   {"t":"begin","v":1,"parts":N,"size":字节数}
 *   {"t":"part","i":0,"d":"<base64 分片>"}
 *   ...
 *   {"t":"end"}
 *   可选：{"t":"reset"} 清空（回到内置题库）
 *
 * 手环回给手机：
 *   {"t":"ack","i":k}   已收到第 k 片
 *   {"t":"ok","n":题数}  保存成功
 *   {"t":"err","m":"..."} 失败原因
 *
 * 收到的 JSON 结构（与安卓端约定）：
 *   {
 *     "schemaVersion": 1,
 *     "updatedAt": "2026-12-12T22:00:00+08:00",
 *     "questions": [{ "ctx": "...", "ans": "...", "from": "作者《篇名》" }]
 *   }
 */
import interconnect from "@system.interconnect"
import file from "@system.file"
import prompt from "@system.prompt"

/** 题库落盘位置（应用私有目录） */
const CTX_FILE = "internal://files/ctx-questions.json"
/** 题目数量上限，防止手机端误发过大内容把手环撑爆 */
const MAX_QUESTIONS = 300
/** 单个字段长度上限 */
const MAX_CTX = 240
const MAX_ANS = 80
const MAX_FROM = 60

let connect = null
let bank = null // 对外提供的题目（来自手机）
let bankBytes = 0 // 题库文件字节数（回传给手机显示）
let preloaded = false
let rx = null // 正在接收的分片
let statusCb = null

function toast(msg) {
  try {
    prompt.showToast({ message: msg, duration: 2500 })
  } catch (e) {}
}

/** 递归统计应用文件目录的真实占用（字节数 + 文件数 + 题目数） */
function computeStorage(cb) {
  let used = 0
  let files = 0
  function walk(uri, done) {
    try {
      file.list({
        uri: uri,
        success: (data) => {
          const list = (data && data.fileList) || []
          if (!list.length) return done()
          let pending = list.length
          let finished = false
          const tick = () => {
            if (!finished && --pending === 0) {
              finished = true
              done()
              return
            }
            if (!finished && pending === 0) {
              finished = true
              done()
            }
          }
          list.forEach((e) => {
            const isDir = e.type === "dir" || (e.uri && String(e.uri).slice(-1) === "/")
            if (isDir) {
              walk(e.uri, tick)
            } else {
              used += e.length || e.size || 0
              files++
              tick()
            }
          })
        },
        fail: () => done(),
      })
    } catch (e) {
      done()
    }
  }
  walk("internal://files", () => cb(used, files))
}
/** 注册返回给手机的回执 */
function reply(obj) {
  if (!connect) return
  try {
    connect.send({
      data: JSON.stringify(obj),
      fail: () => {},
    })
  } catch (e) {}
}

function emit(text) {
  if (typeof statusCb === "function") {
    try {
      statusCb(text)
    } catch (e) {}
  }
}

/** 校验并归一化题目数组；不合法返回 null */
export function normalizeQuestions(list) {
  if (!list || typeof list.length !== "number") return null
  const out = []
  const seen = {}
  for (let i = 0; i < list.length && out.length < MAX_QUESTIONS; i++) {
    const q = list[i] || {}
    const ctx = typeof q.ctx === "string" ? q.ctx.trim() : ""
    const ans = typeof q.ans === "string" ? q.ans.trim() : ""
    const from = typeof q.from === "string" ? q.from.trim() : ""
    if (!ctx || !ans || !from) continue
    if (ctx.length > MAX_CTX || ans.length > MAX_ANS || from.length > MAX_FROM) continue
    if (seen[ans]) continue
    seen[ans] = 1
    out.push({ ctx: ctx, ans: ans, from: from })
  }
  return out.length ? out : null
}

/** 从文件读题库（同步缓存，异步写回 bank） */
export function preload() {
  if (preloaded) return
  preloaded = true
  try {
    file.readText({
      uri: CTX_FILE,
      success: (data) => {
        try {
          const obj = JSON.parse(data.text)
          const list = normalizeQuestions(obj && obj.questions)
          if (list) {
            bank = list
            bankBytes = data.text.length
            emit("手机题库 " + list.length + " 题")
          }
        } catch (e) {}
      },
      fail: () => {},
    })
  } catch (e) {}
}

/** 页面可注册状态回调 */
export function onStatus(cb) {
  statusCb = cb
}

/** 当前题库（手机导入优先，没有返回 null） */
export function getBank() {
  return bank
}

/** 是否已连接手机 app */
export function isLinkReady() {
  return !!connect
}

function base64ToBytes(b64) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  const map = {}
  for (let i = 0; i < chars.length; i++) map[chars[i]] = i
  const clean = String(b64).replace(/[^A-Za-z0-9+/]/g, "")
  const bytes = []
  let buf = 0
  let bits = 0
  for (let i = 0; i < clean.length; i++) {
    buf = (buf << 6) | map[clean[i]]
    bits += 6
    if (bits >= 8) {
      bits -= 8
      bytes.push((buf >> bits) & 0xff)
    }
  }
  return bytes
}

function bytesToUtf8(bytes) {
  let out = ""
  let i = 0
  while (i < bytes.length) {
    const b = bytes[i++]
    if (b < 0x80) out += String.fromCharCode(b)
    else if (b < 0xe0) out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i++] & 0x3f))
    else if (b < 0xf0) {
      out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f))
    } else {
      let cp =
        ((b & 0x07) << 18) |
        ((bytes[i++] & 0x3f) << 12) |
        ((bytes[i++] & 0x3f) << 6) |
        (bytes[i++] & 0x3f)
      cp -= 0x10000
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff))
    }
  }
  return out
}

/** 收完分片：拼字节 → 解析 JSON → 校验 → 落盘 */
function finishReceive() {
  const state = rx
  rx = null
  if (!state || !state.parts.length) {
    reply({ t: "err", m: "no data" })
    return
  }
  let total = 0
  for (let i = 0; i < state.parts.length; i++) total += state.parts[i].length
  const bytes = new Array(total)
  let off = 0
  for (let i = 0; i < state.parts.length; i++) {
    for (let j = 0; j < state.parts[i].length; j++) bytes[off++] = state.parts[i][j]
  }
  let obj
  try {
    obj = JSON.parse(bytesToUtf8(bytes))
  } catch (e) {
    reply({ t: "err", m: "json parse failed" })
    toast("题库解析失败")
    return
  }
  const list = normalizeQuestions(obj && obj.questions)
  if (!list) {
    reply({ t: "err", m: "invalid questions" })
    toast("题库格式不对")
    return
  }
  const text = JSON.stringify({ schemaVersion: 1, questions: list })
  try {
    file.writeText({
      uri: CTX_FILE,
      text: text,
      success: () => {
        bank = list
        bankBytes = text.length
        reply({ t: "ok", n: list.length, bytes: text.length })
        toast("已导入 " + list.length + " 题")
        emit("手机题库 " + list.length + " 题")
        console.log("[CTX] imported " + list.length + " questions")
      },
      fail: (d, code) => {
        reply({ t: "err", m: "write failed " + code })
        toast("保存失败 " + code)
      },
    })
  } catch (e) {
    reply({ t: "err", m: "write exception" })
  }
}

function handleFrame(raw) {
  let msg
  try {
    msg = typeof raw === "string" ? JSON.parse(raw) : raw
  } catch (e) {
    return
  }
  // 手机端「读取手环存储」：{tag:"file", stat:"get_storage_info"}
  if (msg && msg.tag === "file" && msg.stat === "get_storage_info") {
    computeStorage((used, files) => {
      reply({
        tag: "file",
        stat: "get_storage_info_result",
        used: used,
        files: files,
        questions: bank ? bank.length : 0,
        bytes: bankBytes,
      })
    })
    return
  }
  if (!msg || !msg.t) return
  if (msg.t === "ping") {
    // 手机端「检测通信」用：回一个当前题库规模，证明链路通
    reply({ t: "ok", pong: 1, n: bank ? bank.length : 0, bytes: bankBytes })
    return
  }
  if (msg.t === "begin") {
    rx = { parts: [], expect: msg.parts || 0 }
    reply({ t: "ack", i: -1 })
    return
  }
  if (msg.t === "part") {
    if (!rx) return
    const idx = msg.i || 0
    rx.parts[idx] = base64ToBytes(msg.d || "")
    reply({ t: "ack", i: idx })
    return
  }
  if (msg.t === "end") {
    finishReceive()
    return
  }
  if (msg.t === "reset") {
    try {
      file.delete({ uri: CTX_FILE, success: () => {}, fail: () => {} })
    } catch (e) {}
    bank = null
    reply({ t: "ok", n: 0 })
    toast("已恢复内置题库")
    emit("内置题库")
  }
}

/** 应用启动时调用一次：建立 interconnect 监听 */
export function initSync(cb) {
  if (typeof cb === "function") statusCb = cb
  if (connect) return
  try {
    connect = interconnect.instance()
  } catch (e) {
    console.log("[CTX] interconnect unavailable: " + e)
    return
  }
  connect.onmessage = (res) => {
    handleFrame(res && res.data)
  }
  connect.onopen = () => {
    emit("已连上手机 app")
  }
  connect.onclose = () => {
    emit("手机连接断开")
  }
  connect.onerror = (e) => {
    console.log("[CTX] interconnect error " + JSON.stringify(e || {}))
  }
  preload()
}
