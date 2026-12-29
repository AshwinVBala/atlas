import assert from "node:assert/strict"
import { test } from "node:test"
import { detect, detectSegment, ibanValid, KINDS, literalMatcher, luhn, nameIndex } from "../src/privacy-detect.ts"
import { createDetectorPool, PrivacyCheckError, protectRequest, restoreReply, restoreText, restoringStream, type Vault } from "../src/privacy.ts"

const join = (...parts: string[]) => parts.join("")

function found(text: string, options: { personal?: boolean; names?: string[] } = {}) {
  return detectSegment(text, { personal: options.personal ?? true, names: nameIndex(options.names ?? []) }).map((span) => `${KINDS[span.kind]}:${text.slice(span.start, span.end)}`)
}

test("finds each kind of secret, in prose, headers, URLs, .env, JSON, YAML and code", () => {
  const openai = join("sk-", "proj-", "EXAMPLE", "0".repeat(30), "9")
  const pem = join("-----BEGIN ", "OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END ", "OPENSSH PRIVATE KEY-----")
  const cases: [string, string[]][] = [
    [`key ${openai} here`, [`secret:${openai}`]],
    [`before\n${pem}\nafter`, [`secret:${pem}`]],
    [join("tok ", "gho_", "EXAMPLE", "1".repeat(29)), [join("secret:", "gho_", "EXAMPLE", "1".repeat(29))]],
    [join("id ", "ASIA", "EXAMPLE", "123456789"), [join("secret:", "ASIA", "EXAMPLE", "123456789")]],
    [join("x ", "xox", "p-", "1234567890-EXAMPLE"), [join("secret:", "xox", "p-", "1234567890-EXAMPLE")]],
    [join("g ", "AIza", "Sy", "EXAMPLE", "x".repeat(26)), [join("secret:", "AIza", "Sy", "EXAMPLE", "x".repeat(26))]],
    [join("s ", "rk", "_live_", "EXAMPLE123456"), [join("secret:", "rk", "_live_", "EXAMPLE123456")]],
    ["Authorization: Bearer abc123EXAMPLE456def", ["secret:abc123EXAMPLE456def"]],
    ["authorization = 'Token EXAMPLE-token-123'", ["secret:EXAMPLE-token-123"]],
    ["redis://:EXAMPLEpw77@cache.example.net:6379", ["secret:EXAMPLEpw77"]],
    ["export GITHUB_TOKEN=EXAMPLEenvtoken9", ["secret:EXAMPLEenvtoken9"]],
    ["DB_PASSWORD=letmein", ["secret:letmein"]],
    ['{ "apiKey": "EXAMPLE-json-key-1" }', ["secret:EXAMPLE-json-key-1"]],
    ["passwd: hunter2EXAMPLE", ["secret:hunter2EXAMPLE"]],
    ['client_secret := "EXAMPLE-go-secret"', ["secret:EXAMPLE-go-secret"]],
    ["aws_secret_access_key = EXAMPLEwJalrXUtnFEMIK7MDENG", ["secret:EXAMPLEwJalrXUtnFEMIK7MDENG"]],
    ["db:\n  password: correcthorsebattery\n  user: app", ["secret:correcthorsebattery"]],
    ["password=correcthorsebattery", ["secret:correcthorsebattery"]],
    ["  - token: exampletokenletters", ["secret:exampletokenletters"]],
    ["api_key = API_KEY\nAPI_TOKEN = DEFAULT_TOKEN\nconst o = { token: token, secret: makeSecret }", []],
  ]
  for (const [text, expected] of cases) assert.deepEqual(found(text), expected, text)
})

test("finds personal details and internal addresses, and checks card and IBAN check digits", () => {
  const cases: [string, string[]][] = [
    ["mail pat.rowe+news@quokka-mail.dev now", ["email:pat.rowe+news@quokka-mail.dev"]],
    ["call +44 20 7946 0958 or 212-555-0175", ["phone:+44 20 7946 0958", "phone:212-555-0175"]],
    ["card 5555-5555-5555-4444 and 378282246310005", ["card:5555-5555-5555-4444", "card:378282246310005"]],
    ["card 4111 1111 1111 1112", []],
    ["ssn 078-05-1120, not 000-12-3456 or 666-12-3456", ["ssn:078-05-1120"]],
    ["iban DE89 3704 0044 0532 0130 00", ["iban:DE89 3704 0044 0532 0130 00"]],
    ["iban GB82 WEST 1234 5698 7654 33", []],
    ["/Users/pat/x /home/rowe/y C:\\Users\\Pat Rowe\\Desktop D:/Users/prowe/z /home/runner/w", ["user:pat", "user:rowe", "user:Pat Rowe", "user:prowe"]],
    ["10.1.2.3 172.31.0.9 192.168.0.1 100.127.0.1 172.32.0.1 8.8.8.8", ["ip:10.1.2.3", "ip:172.31.0.9", "ip:192.168.0.1", "ip:100.127.0.1"]],
    ["fd00::5 fe80::1ff:fe23:4567:890a 2001:db8::1", ["ip:fd00::5", "ip:fe80::1ff:fe23:4567:890a"]],
    ["ci.build.internal, Pats-MacBook.local, git.corp, nas.lan", ["host:ci.build.internal", "host:Pats-MacBook.local", "host:git.corp", "host:nas.lan"]],
  ]
  for (const [text, expected] of cases) assert.deepEqual(found(text), expected, text)
  assert.ok(luhn("4111111111111111") && !luhn("4111111111111112"))
  assert.ok(ibanValid("GB82WEST12345698765432") && !ibanValid("GB82WEST12345698765433") && !ibanValid("GB82WEST1234569876543"))
})

test("finds only the full names of the organization's own members", () => {
  const names = ["Pat Rowe", "Mira van Dalen", "Solo", "J. Doe"]
  assert.deepEqual(found("Pat Rowe and pat  rowe and Mira van Dalen, but not Pat, Rowe, Solo or Pat\nRowe", { names }), ["name:Pat Rowe", "name:pat  rowe", "name:Mira van Dalen"])
  assert.deepEqual(found("Pat Rowe", { names: [] }), [])
  assert.deepEqual(found("Pat Rowe", { names, personal: false }), [])
})

test("leaves commit hashes, UUIDs, localhost, example addresses, references, keys and random strings alone", () => {
  const text = [
    "commit 3f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39 uuid 123e4567-e89b-12d3-a456-426614174000",
    "localhost:3000 127.0.0.1 ::1 0.0.0.0 1.2.3.4",
    "a@example.com b@example.org c@sub.example.net d@x.test e@y.invalid git@github.com:org/repo.git",
    "process.env.API_KEY ${API_KEY} $API_KEY %API_KEY% {{ secrets.TOKEN }}",
    "const token = getToken(); password: z.string(); apiKey: config.apiKey; secret = os.environ['X']",
    'token: "${TOKEN}" password = "<your-password>" api_key: "xxxxxxxx" token_type: "Bearer" max_tokens: 4096',
    "a8Fk2LmQ9zXw7VbN3cRt e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "react@18.2.0 lodash@4.17.21 v1.2.3 2026-12-28 1766400000 src/home/index.ts .env.local",
    "Bearer token is required. The Authorization header carries it.",
    "SEYALI_EMAIL_00012 and seyali_email_0001",
  ].join("\n")
  assert.deepEqual(found(text), [])
})

test("hides base64 media data from detection, and turns stand-in look-alikes in the request into values", () => {
  const media = `data:image/png;base64,${"A".repeat(40)}sk-test-${"0".repeat(30)}${"B".repeat(40)}`
  assert.deepEqual(found(media), [])
  assert.deepEqual(found("see SEYALI_EMAIL_0001 there"), ["placeholder:SEYALI_EMAIL_0001"])
})

test("a secret found once is hidden everywhere it appears, and overlapping finds merge", () => {
  const spans = detect({ segments: ["DB_PASSWORD=Example-Pass-99", "the password is Example-Pass-99, ok"], personal: true, names: [] })
  assert.deepEqual(Array.from(spans), [0, 12, 27, 0, 1, 16, 31, 0])
  const find = literalMatcher(["abcdef12", "ef123456"])
  assert.deepEqual(find("xxabcdef123456yy", 0), [{ start: 2, end: 14, kind: 0 }])
})

const nullDetector = async () => new Int32Array()

test("stand-ins are numbered by first appearance through the messages, then the tools, and clashes get their own", async () => {
  const body: Record<string, unknown> = {
    messages: [
      { role: "user", content: "mail b@quokka-mail.dev and SEYALI_EMAIL_0001" },
      { role: "user", content: "again b@quokka-mail.dev and a@quokka-mail.dev" },
    ],
    tools: [{ type: "function", function: { name: "send", description: "to c@quokka-mail.dev or a@quokka-mail.dev", parameters: { type: "object", properties: { to: { type: "string", enum: ["d@quokka-mail.dev"] } } } } }],
  }
  const real = { detector: (request: Parameters<typeof detect>[0]) => Promise.resolve(detect(request)), timeoutMs: 1_000, names: [], personal: true, cacheKey: (value: string) => value }
  const { vault, counts } = await protectRequest(body, real)
  assert.deepEqual(body.messages, [
    { role: "system", content: (body.messages as { content: string }[])[0]?.content },
    { role: "user", content: "mail SEYALI_EMAIL_0001 and SEYALI_PLACEHOLDER_0001" },
    { role: "user", content: "again SEYALI_EMAIL_0001 and SEYALI_EMAIL_0002" },
  ])
  assert.equal(JSON.stringify(body.tools).includes("to SEYALI_EMAIL_0003 or SEYALI_EMAIL_0002"), true)
  assert.equal(JSON.stringify(body.tools).includes('"enum":["SEYALI_EMAIL_0004"]'), true)
  assert.deepEqual(Object.fromEntries(counts), { email: 4, placeholder: 1 })
  const tally = { unmatched: 0 }
  assert.equal(restoreText("SEYALI_EMAIL_0001 SEYALI_PLACEHOLDER_0001", vault, false, tally), "b@quokka-mail.dev SEYALI_EMAIL_0001")
  assert.equal(tally.unmatched, 0)
})

test("a stand-in the model changed is left as it came and counted", () => {
  const vault: Vault = { real: new Map([["SEYALI_EMAIL_0001", "a@quokka-mail.dev"]]) }
  const tally = { unmatched: 0 }
  const text = "SEYALI_EMAIL_0001 seyali_email_0001 SEYALI_EMAIL_00012 SEYALI_EMAIL_0002 SEYALIEMAIL0001"
  assert.equal(restoreText(text, vault, false, tally), "a@quokka-mail.dev seyali_email_0001 SEYALI_EMAIL_00012 SEYALI_EMAIL_0002 SEYALIEMAIL0001")
  assert.equal(tally.unmatched, 4)
  const reply = { choices: [{ message: { role: "assistant", content: "SEYALI_EMAIL_0001", tool_calls: [{ id: "SEYALI_EMAIL_0001", function: { name: "SEYALI_EMAIL_0001", arguments: '{"to":"SEYALI_EMAIL_0001"}' } }] } }] }
  restoreReply(reply, vault, tally)
  assert.deepEqual(reply.choices[0]?.message.tool_calls[0], { id: "SEYALI_EMAIL_0001", function: { name: "SEYALI_EMAIL_0001", arguments: '{"to":"a@quokka-mail.dev"}' } })
})

async function through(stream: TransformStream<Uint8Array, Uint8Array>, parts: string[]) {
  const encoder = new TextEncoder()
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part))
      controller.close()
    },
  })
  return new Response(source.pipeThrough(stream)).text()
}

function frames(text: string) {
  return text
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: {"))
    .map((frame) => JSON.parse(frame.slice(6)) as { choices: { delta: { content?: string; tool_calls?: { index: number; function: { arguments: string } }[] }; finish_reason: string | null }[] })
}

test("the stream restorer handles a stand-in split at every position, in content and two tool calls at once", async () => {
  const value = 'He said "hi"\\\nbye'
  const vault: Vault = { real: new Map([["SEYALI_SECRET_0001", value]]) }
  const token = "SEYALI_SECRET_0001"
  const chunk = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  for (let split = 0; split <= token.length; split++) {
    const tally = { unmatched: 0 }
    const text = await through(restoringStream(vault, tally, () => "data: failed\n\n"), [
      ": keepalive\n\n",
      chunk({ content: `A ${token.slice(0, split)}` }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: `{"a":"${token.slice(0, split)}` } }, { index: 1, function: { arguments: `{"b":"${token.slice(0, token.length - split)}` } }] }),
      chunk({ content: `${token.slice(split)} B` }),
      chunk({ tool_calls: [{ index: 1, function: { arguments: `${token.slice(token.length - split)}"}` } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: `${token.slice(split)}"}` } }] }),
      chunk({ content: ` ${token}` }),
      chunk({}, "stop"),
      "data: [DONE]\n\n",
    ])
    assert.match(text, /^: keepalive\n\n/)
    const parsed = frames(text)
    const content = parsed.map((frame) => frame.choices[0]?.delta.content ?? "").join("")
    assert.equal(content, `A ${value} B ${value}`, `split ${split}`)
    for (const index of [0, 1]) {
      const args = parsed.flatMap((frame) => frame.choices[0]?.delta.tool_calls ?? []).filter((call) => call.index === index).map((call) => call.function.arguments).join("")
      assert.deepEqual(JSON.parse(args), index === 0 ? { a: value } : { b: value }, `call ${index}, split ${split}`)
    }
    const finish = parsed.findIndex((frame) => frame.choices[0]?.finish_reason === "stop")
    assert.ok(parsed.slice(finish + 1).every((frame) => !frame.choices[0]?.delta.content), "nothing after the finish chunk")
    assert.equal(tally.unmatched, 0)
  }
})

test("the stream restorer ends the reply with the plain error when restoring fails", async () => {
  const vault: Vault = {
    real: {
      get: () => {
        throw new Error("broken")
      },
      size: 1,
    } as unknown as ReadonlyMap<string, string>,
  }
  const text = await through(restoringStream(vault, { unmatched: 0 }, () => 'data: {"error":{"message":"plain"}}\n\ndata: [DONE]\n\n'), [`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "SEYALI_SECRET_0001 x" } }] })}\n\n`, "data: [DONE]\n\n"])
  assert.equal(text, 'data: {"error":{"message":"plain"}}\n\ndata: [DONE]\n\n')
})

test("the worker pool cuts off a slow job, refuses it, and keeps serving", async () => {
  const pool = createDetectorPool(1)
  try {
    const huge = `${"DB_PASSWORD=Example-Pass-99 mail a@quokka-mail.dev ".repeat(200_000)}`
    await assert.rejects(pool.detect({ segments: [huge], personal: true, names: [] }, 5), PrivacyCheckError)
    const spans = await pool.detect({ segments: ["mail a@quokka-mail.dev"], personal: true, names: [] }, 5_000)
    assert.deepEqual(Array.from(spans), [0, 5, 22, KINDS.indexOf("email")])
  } finally {
    await pool.close()
  }
  await assert.rejects(protectRequest({ messages: [{ role: "user", content: "x" }] }, { detector: () => new Promise<Int32Array>(() => undefined), timeoutMs: 10, names: [], personal: true, cacheKey: (value) => value }), PrivacyCheckError)
  await assert.rejects(protectRequest({ messages: [{ role: "user", content: "x" }] }, { detector: async () => new Int32Array([0, 0, 99, 0]), timeoutMs: 10, names: [], personal: true, cacheKey: (value) => value }), PrivacyCheckError)
  await assert.doesNotReject(protectRequest({ messages: [] }, { detector: nullDetector, timeoutMs: 10, names: [], personal: true, cacheKey: (value) => value }))
})

const CRAFTED: Record<string, string> = {
  "assignments": "token=".repeat(90_000),
  "unterminated quotes": 'password:"'.repeat(50_000),
  "private key starts": "-----BEGIN PRIVATE KEY-----".repeat(20_000),
  "JWT starts": "eyJ".repeat(170_000),
  "phone runs": "+1 ".repeat(170_000),
  "card runs": "4111 ".repeat(100_000),
  "IBAN runs": "GB82 ".repeat(100_000),
  "email local parts": `${"a".repeat(63)}@`.repeat(8_000),
  "host labels": "a.".repeat(250_000),
  "IPv6 groups": "fd00:".repeat(100_000),
  "home folders": "/home/".repeat(85_000),
  "bearer words": "Bearer ".repeat(70_000),
  "URL schemes": "a://b:c".repeat(70_000),
  "stand-in look-alikes": "SEYALI_A".repeat(60_000),
  "many distinct secrets": Array.from({ length: 20_000 }, (_, at) => `token=EXAMPLE${String(at).padStart(8, "0")}`).join(" "),
  "member names": "Pat Rowe Pat ".repeat(40_000),
  "escaped quotes": '{\\"password\\":\\"'.repeat(32_000),
  "escaped values": `\\"token\\": \\"${"a\\\\b".repeat(80_000)}`,
  "unclosed escaped values": `token:\\"${"x".repeat(1_000)}"`.repeat(500),
  "--password runs": "--password ".repeat(45_000),
  "--password quotes": '--password "'.repeat(40_000),
  "dash runs": " -a".repeat(160_000),
  "_PASS names": "DB_PASS=".repeat(60_000),
  "possessives": "Avery Quillfeather's ".repeat(24_000),
  "curly possessives": "Avery Quillfeather\u2019\u2019".repeat(24_000),
  "initials": "Jordan B. Jordan B ".repeat(26_000),
}

test("detection stays fast on long and crafted input", (context) => {
  const names = Array.from({ length: 2_000 }, (_, at) => `Pat${at} Rowe${at}`).concat(["Pat Rowe", "Avery Quillfeather", "Jordan B. Pikeworth"])
  const normal = `Please refactor auth.ts for pat@quokka-mail.dev.\nDB_PASSWORD=Example-Pass-99\n${"const value = compute(input)\n".repeat(150)}`
  const long = `${"export function handler(request) { return fetch(`https://api.example.com/v1/items?id=${request.id}`) } // mail pat@quokka-mail.dev\n".repeat(4_000)}`.slice(0, 500_000)
  const time = (text: string) => {
    const started = performance.now()
    detect({ segments: [text], personal: true, names })
    return performance.now() - started
  }
  time(normal)
  context.diagnostic(`normal (${normal.length} chars): ${time(normal).toFixed(2)} ms`)
  context.diagnostic(`long (${long.length} chars): ${time(long).toFixed(1)} ms`)
  let slowest = 0
  for (const [label, text] of Object.entries(CRAFTED)) {
    const ms = time(text)
    slowest = Math.max(slowest, ms)
    context.diagnostic(`crafted ${label} (${text.length} chars): ${ms.toFixed(1)} ms`)
  }
  assert.ok(slowest < 1_000, `slowest crafted input took ${slowest.toFixed(0)} ms`)
})

test("finds Seyali, GitLab, npm and Hugging Face tokens, and leaves short look-alikes in prose alone", () => {
  const sey = join("sey", "_", "EXAMPLE", "0".repeat(35), "9")
  const admin = join("sey", "_adm_", "EXAMPLE", "1".repeat(35), "9")
  const scim = join("sey", "_scim_", "EXAMPLE", "2".repeat(35), "9")
  const session = join("sey", "_ses_", "EXAMPLE", "3".repeat(35), "9")
  const gitlab = join("glpat", "-", "EXAMPLE", "0".repeat(13))
  const npm = join("npm", "_", "EXAMPLE", "0".repeat(29))
  const huggingFace = join("hf", "_", "EXAMPLE", "x".repeat(27))
  const cases: [string, string[]][] = [
    [`use ${sey} now`, [`secret:${sey}`]],
    [`admin ${admin}, scim ${scim}, session ${session}`, [`secret:${admin}`, `secret:${scim}`, `secret:${session}`]],
    [`gitlab ${gitlab}`, [`secret:${gitlab}`]],
    [`registry ${npm}`, [`secret:${npm}`]],
    [`hub ${huggingFace}`, [`secret:${huggingFace}`]],
    ["keys start with sey_ or sey_adm_, shown as sey_adm_Ab12Cd, and npm_config_cache, hf_hub_download, glpat-short stay", []],
  ]
  for (const [text, expected] of cases) assert.deepEqual(found(text), expected, text)
})

test("finds passphrases, pwd, names ending in _PASS, SECRET_KEY_BASE and --password with a space or an equals sign", () => {
  const cases: [string, string[]][] = [
    ["passphrase: correct-horse-EXAMPLE", ["secret:correct-horse-EXAMPLE"]],
    ['{"pwd": "hunterEXAMPLE"}', ["secret:hunterEXAMPLE"]],
    ["DB_PASS=letmein", ["secret:letmein"]],
    ["SMTP_PASS: mailEXAMPLE7", ["secret:mailEXAMPLE7"]],
    ["SECRET_KEY_BASE=EXAMPLEbase0123456789", ["secret:EXAMPLEbase0123456789"]],
    ["mysql --user app --password Example-Pass-99 db", ["secret:Example-Pass-99"]],
    ["login --password hunterexample --verbose", ["secret:hunterexample"]],
    ["login --password=hunterexample", ["secret:hunterexample"]],
    ["run --db-password 'quoted EXAMPLE pass'", ["secret:quoted EXAMPLE pass"]],
    ["tool --api-token EXAMPLEtoken42", ["secret:EXAMPLEtoken42"]],
  ]
  for (const [text, expected] of cases) assert.deepEqual(found(text), expected, text)
  const alone = "docker login --password-stdin; login --password $DB_PASSWORD --password ${PASS} --password --verbose; PWD=/srv/app OLDPWD=/srv; bypass: open; compass=north"
  assert.deepEqual(found(alone), [])
})

test("finds backslash-escaped JSON, as in curl commands and JSON inside tool results", () => {
  const basic = Buffer.from("demo:EXAMPLE-pass-2").toString("base64")
  const cases: [string, string[]][] = [
    ['curl -d "{\\"password\\":\\"Example-Pass-99\\"}" https://api.example.com', ["secret:Example-Pass-99"]],
    ['{"result": "{\\"client_secret\\": \\"EXAMPLEclientSecret7\\", \\"name\\": \\"x\\"}"}', ["secret:EXAMPLEclientSecret7"]],
    [`{\\"headers\\": {\\"Authorization\\": \\"Basic ${basic}\\"}}`, [`secret:${basic}`]],
    ['{\\"token\\":\\"EX\\\\\\"AMPLE\\\\\\\\tok\\"}', ['secret:EX\\\\\\"AMPLE\\\\\\\\tok']],
    ['{\\"api_key\\": \\"${API_KEY}\\", \\"token_count\\": 12}', []],
  ]
  for (const [text, expected] of cases) assert.deepEqual(found(text), expected, text)
})

test("finds members' names with a possessive and with or without a middle initial, and still needs a first and last name", () => {
  const names = ["Avery Quillfeather", "Jordan B. Pikeworth", "Rowan Tiddlesby"]
  assert.deepEqual(found("Avery Quillfeather's notes and Avery Quillfeather\u2019s plan, 'Avery Quillfeather', Rowan Tiddlesby'", { names }), [
    "name:Avery Quillfeather",
    "name:Avery Quillfeather",
    "name:Avery Quillfeather",
    "name:Rowan Tiddlesby",
  ])
  assert.deepEqual(found("Jordan B. Pikeworth, Jordan B Pikeworth, Jordan Pikeworth's, but not Jordan, B. Pikeworth or Pikeworth", { names }), [
    "name:Jordan B. Pikeworth",
    "name:Jordan B Pikeworth",
    "name:Jordan Pikeworth",
  ])
  assert.deepEqual(found("Avery's Quillfeather", { names }), [])
})

test("a value under a secret-named key is hidden whole, and an Authorization value keeps its scheme", () => {
  const basic = Buffer.from("demo:EXAMPLE-pass-3").toString("base64")
  const segments = ["Example-Pass-99", "EXAMPLEtokenvalue", `Basic ${basic}`, "Example-Pass-99 again", "plain", "${API_TOKEN}", "/srv/app"]
  const keys = ["password", "API_TOKEN", "Authorization", "note", "path", "token", "PWD"]
  const spans = Array.from(detect({ segments, keys, personal: true, names: [] }))
  const out: string[] = []
  for (let at = 0; at < spans.length; at += 4) out.push(`${KINDS[spans[at + 3] ?? 0]}:${segments[spans[at] ?? 0]?.slice(spans[at + 1], spans[at + 2])}`)
  assert.deepEqual(out, ["secret:Example-Pass-99", "secret:EXAMPLEtokenvalue", `secret:${basic}`, "secret:Example-Pass-99"])
})
