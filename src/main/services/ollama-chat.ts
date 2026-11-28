/**
 * Her chat goes to a local Ollama model through Ollama's own /api/chat, not its OpenAI-style
 * /v1/chat/completions. The /v1 endpoint ignores num_ctx, so a model ran with the server's default
 * context: 2048 tokens when the Ollama app started it, while her prompt (persona, tools, the
 * conversation) is about 5400 before anything is said. Ollama cut it from the start, the persona
 * went first and she answered like a plain assistant. /api/chat takes the context with each request.
 *
 * The callers keep speaking OpenAI: the request is translated here and the answer translated back.
 * No Electron or fs here, so the translation can be tested on its own.
 */

type Body = Record<string, any>

/**
 * Context for her chat with any local model. Large enough for her prompt plus a long conversation,
 * and the same for every chat request, so Ollama never reloads the model between two of them. The
 * capri Modelfile asks for the same size.
 */
export const LOCAL_CHAT_NUM_CTX = 12288

/** Ollama on this computer, asked through its OpenAI-style chat endpoint */
export function isLocalOllamaChat(url: string): boolean {
  try {
    const u = new URL(url)
    return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(u.hostname) && u.port === '11434' && /\/v1\/chat\/completions\/?$/.test(u.pathname)
  } catch {
    return false
  }
}

/** Ollama on this computer, asked through its own /api/chat or /api/generate */
export function isLocalOllamaNative(url: string): boolean {
  try {
    const u = new URL(url)
    return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(u.hostname) && u.port === '11434' && /^\/api\/(?:chat|generate)\/?$/.test(u.pathname)
  } catch {
    return false
  }
}

/**
 * The same context for every text request: Ollama reloads a model whenever the context changes
 * (measured 2.5 s of GPU and CPU each time), so the translator, memory, game comments and her chat
 * all ask for LOCAL_CHAT_NUM_CTX unless they chose one. A request with pictures keeps its own
 * (the vision calls set theirs), and so does one that already says it.
 */
export function withChatContext(body: Body): Body {
  const options = (body.options && typeof body.options === 'object' ? body.options : {}) as Body
  if (options.num_ctx !== undefined) return body
  const hasImages = Array.isArray(body.images) || (Array.isArray(body.messages) && body.messages.some((m: Body) => Array.isArray(m?.images) && m.images.length))
  if (hasImages) return body
  return { ...body, options: { ...options, num_ctx: LOCAL_CHAT_NUM_CTX } }
}

/** "data:image/png;base64,AAAA" -> "AAAA" (Ollama takes bare base64) */
function bareBase64(url: string): string | null {
  const m = /^data:[^;,]+;base64,(.+)$/s.exec(url)
  return m ? m[1] : null
}

function toNativeMessage(msg: Body, toolNames: Map<string, string>): Body {
  const out: Body = { role: msg.role }
  if (Array.isArray(msg.content)) {
    const text: string[] = []
    const images: string[] = []
    for (const part of msg.content) {
      if (part?.type === 'text') text.push(String(part.text ?? ''))
      else if (part?.type === 'image_url') {
        const b64 = bareBase64(String(part.image_url?.url ?? part.image_url ?? ''))
        if (b64) images.push(b64)
      }
    }
    out.content = text.join('\n')
    if (images.length) out.images = images
  } else {
    out.content = msg.content == null ? '' : String(msg.content)
  }
  if (Array.isArray(msg.images) && msg.images.length) out.images = msg.images
  if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
    out.tool_calls = msg.tool_calls.map((c: Body) => {
      const fn = c.function || {}
      let args: unknown = fn.arguments ?? {}
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args || '{}')
        } catch {
          args = {}
        }
      }
      if (c.id && fn.name) toolNames.set(String(c.id), String(fn.name))
      return { function: { name: fn.name, arguments: args } }
    })
  }
  if (msg.role === 'tool') {
    const name = msg.name || (msg.tool_call_id ? toolNames.get(String(msg.tool_call_id)) : undefined)
    if (name) out.tool_name = name
  }
  return out
}

/** OpenAI chat request -> Ollama /api/chat request, with the context she needs */
export function toNativeChat(req: Body, numCtx = LOCAL_CHAT_NUM_CTX): Body {
  const toolNames = new Map<string, string>()
  const options: Body = { num_ctx: numCtx }
  if (req.temperature !== undefined) options.temperature = req.temperature
  if (req.top_p !== undefined) options.top_p = req.top_p
  if (typeof req.max_tokens === 'number' && req.max_tokens > 0) options.num_predict = req.max_tokens
  if (typeof req.max_completion_tokens === 'number' && req.max_completion_tokens > 0) options.num_predict = req.max_completion_tokens
  if (req.presence_penalty !== undefined) options.presence_penalty = req.presence_penalty
  if (req.frequency_penalty !== undefined) options.frequency_penalty = req.frequency_penalty
  if (req.stop !== undefined) options.stop = Array.isArray(req.stop) ? req.stop : [req.stop]
  if (req.seed !== undefined) options.seed = req.seed

  const body: Body = {
    model: req.model,
    messages: (Array.isArray(req.messages) ? req.messages : []).map((m: Body) => toNativeMessage(m, toolNames)),
    stream: false,
    options
  }
  if (Array.isArray(req.tools) && req.tools.length) body.tools = req.tools
  if (req.response_format?.type === 'json_object') body.format = 'json'
  if (req.reasoning_effort === 'none') body.think = false
  if (req.keep_alive !== undefined) body.keep_alive = req.keep_alive
  return body
}

/** Ollama /api/chat answer -> OpenAI chat completion */
export function fromNativeChat(data: Body): Body {
  const msg = data?.message || {}
  const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
  const message: Body = { role: 'assistant', content: msg.content ?? '' }
  if (calls.length) {
    message.tool_calls = calls.map((c: Body, i: number) => ({
      id: c.id || `call_${Date.now().toString(36)}_${i}`,
      type: 'function',
      function: {
        name: c.function?.name,
        arguments: typeof c.function?.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function?.arguments ?? {})
      }
    }))
  }
  const prompt = Number(data?.prompt_eval_count) || 0
  const completion = Number(data?.eval_count) || 0
  return {
    id: `chatcmpl-ollama-${Date.now().toString(36)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: data?.model,
    choices: [{ index: 0, message, finish_reason: calls.length ? 'tool_calls' : data?.done_reason === 'length' ? 'length' : 'stop' }],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
  }
}

/** "http://localhost:11434/v1/chat/completions" -> "http://localhost:11434/api/chat" */
export function nativeChatUrl(url: string): string {
  const u = new URL(url)
  u.pathname = '/api/chat'
  return u.toString()
}
