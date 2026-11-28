// Her chat with a local model goes to Ollama's /api/chat with the context she needs, and comes back
// in the OpenAI shape the callers read
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import ts from 'typescript'

const source = readFileSync(new URL('../src/main/services/ollama-chat.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
const lib = {}
runInNewContext(outputText, { exports: lib, URL })
// Same-realm copies: objects made inside the vm context have their own prototypes
const j = (v) => JSON.parse(JSON.stringify(v))
const { isLocalOllamaChat, isLocalOllamaNative, nativeChatUrl, LOCAL_CHAT_NUM_CTX } = lib
const withChatContext = (body) => j(lib.withChatContext(body))
const toNativeChat = (req) => j(lib.toNativeChat(req))
const fromNativeChat = (data) => j(lib.fromNativeChat(data))

test('only Ollama on this computer, through its OpenAI-style chat, is translated', () => {
  for (const url of ['http://localhost:11434/v1/chat/completions', 'http://127.0.0.1:11434/v1/chat/completions', 'http://[::1]:11434/v1/chat/completions']) {
    assert.equal(isLocalOllamaChat(url), true, url)
  }
  for (const url of [
    'http://localhost:1234/v1/chat/completions', // LM Studio
    'https://api.openai.com/v1/chat/completions',
    'http://192.168.1.20:11434/v1/chat/completions', // Ollama on another PC
    'http://localhost:11434/api/chat',
    'http://localhost:11434/v1/models',
    'not a url'
  ]) {
    assert.equal(isLocalOllamaChat(url), false, url)
  }
  assert.equal(nativeChatUrl('http://localhost:11434/v1/chat/completions'), 'http://localhost:11434/api/chat')
})

test('the request keeps everything and asks for the context', () => {
  const req = {
    model: 'gemma3:4b',
    temperature: 0.7,
    max_tokens: 400,
    presence_penalty: 0.4,
    frequency_penalty: 0.4,
    stop: '<|end|>',
    reasoning_effort: 'none',
    tool_choice: 'auto',
    tools: [{ type: 'function', function: { name: 'web_search', parameters: { type: 'object', properties: { query: { type: 'string' } } } } }],
    messages: [
      { role: 'system', content: 'You are Capri.' },
      { role: 'user', content: 'search the weather' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{"query":"weather"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'Sunny, 24C' },
      { role: 'user', content: [{ type: 'text', text: 'and this?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }] }
    ]
  }
  const native = toNativeChat(req)
  assert.equal(native.model, 'gemma3:4b')
  assert.equal(native.stream, false)
  assert.equal(native.think, false)
  assert.deepEqual(native.options, { num_ctx: LOCAL_CHAT_NUM_CTX, temperature: 0.7, num_predict: 400, presence_penalty: 0.4, frequency_penalty: 0.4, stop: ['<|end|>'] })
  assert.deepEqual(native.tools, req.tools)
  assert.equal('tool_choice' in native, false)
  assert.deepEqual(native.messages[2], { role: 'assistant', content: '', tool_calls: [{ function: { name: 'web_search', arguments: { query: 'weather' } } }] })
  assert.deepEqual(native.messages[3], { role: 'tool', content: 'Sunny, 24C', tool_name: 'web_search' })
  assert.deepEqual(native.messages[4], { role: 'user', content: 'and this?', images: ['iVBORw0KGgo='] })
  assert.equal(LOCAL_CHAT_NUM_CTX >= 8192, true, 'her prompt is about 5400 tokens before any conversation')
})

test('the answer comes back as an OpenAI completion, tool calls included', () => {
  const plain = fromNativeChat({ model: 'capri', message: { role: 'assistant', content: '[happy] Hey choom!' }, done_reason: 'stop', prompt_eval_count: 5687, eval_count: 12 })
  assert.equal(plain.choices[0].message.content, '[happy] Hey choom!')
  assert.equal(plain.choices[0].finish_reason, 'stop')
  assert.deepEqual(plain.usage, { prompt_tokens: 5687, completion_tokens: 12, total_tokens: 5699 })

  const tool = fromNativeChat({ message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'open_application', arguments: { appOrUrl: 'spotify' } } }] }, done_reason: 'stop' })
  const call = tool.choices[0].message.tool_calls[0]
  assert.equal(tool.choices[0].finish_reason, 'tool_calls')
  assert.equal(call.type, 'function')
  assert.match(call.id, /^call_/)
  assert.equal(call.function.name, 'open_application')
  assert.deepEqual(JSON.parse(call.function.arguments), { appOrUrl: 'spotify' })

  assert.equal(fromNativeChat({ message: { content: 'cut' }, done_reason: 'length' }).choices[0].finish_reason, 'length')
})

test("her other calls to Ollama ask for the chat's context, so the model isn't reloaded between them", () => {
  assert.equal(isLocalOllamaNative('http://127.0.0.1:11434/api/chat'), true)
  assert.equal(isLocalOllamaNative('http://localhost:11434/api/generate'), true)
  assert.equal(isLocalOllamaNative('http://127.0.0.1:11434/api/tags'), false)
  assert.equal(isLocalOllamaNative('http://192.168.1.5:11434/api/chat'), false)
  // The translator warm-up and the memory pass said nothing: they get the chat's size
  assert.deepEqual(withChatContext({ model: 'capri', messages: [{ role: 'user', content: 'hi' }], options: { num_predict: 1 } }).options, { num_predict: 1, num_ctx: LOCAL_CHAT_NUM_CTX })
  assert.deepEqual(withChatContext({ model: 'capri', prompt: '', keep_alive: '30m' }).options, { num_ctx: LOCAL_CHAT_NUM_CTX })
  // A size chosen on purpose (the coding agent, vision) stays
  assert.deepEqual(withChatContext({ model: 'x', options: { num_ctx: 16384 } }).options, { num_ctx: 16384 })
  // Pictures keep their own: the vision calls set VISION_NUM_CTX
  assert.equal(withChatContext({ model: 'gemma3', prompt: 'look', images: ['AAAA'] }).options, undefined)
  assert.equal(withChatContext({ model: 'gemma3', messages: [{ role: 'user', content: 'look', images: ['AAAA'] }] }).options, undefined)
})
