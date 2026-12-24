# Model limits: context window and output limit

A self-hosted model often has a smaller context window and output limit than the engine assumes for a model it does
not know (a 200,000-token window and 32,000 tokens of output). A server that holds a model to, say, a 16,384-token
window with at most 1,024 tokens of output refuses a request for 32,000 tokens of output, and refuses a conversation
that grows past its window. Owners record each model's limits in the console, Guard enforces the output limit, and
Seyali Agent plans its requests and compaction around both.

## Setting the limits

On **Model providers**, the table of models has a **Context** and a **Max output** column. Owners type the model's
context window and the most tokens it may write. Empty means unknown. The values are kept with the provider under the
model's upstream name:

```json
PATCH /api/v1/providers/<id>
{ "modelLimits": { "seyali-cyber": { "context": 16384, "output": 1024 } } }
```

| Field | Rule |
|---|---|
| `context` | Whole number of tokens, at least 1,024, or `null` for unknown. Prompt and reply together. |
| `output` | Whole number of tokens, at least 1, or `null` for unknown. Less than `context` when both are set. |

A `PATCH` replaces the whole `modelLimits` map, as for `imageInput`. The audit log's `provider.updated` entry records it.

Staff set the same limits for the models ParaFrames offers to customers on **Platform models**, with
`PATCH /staff/api/providers/<id>`. Customers' requests are held to them in the same way.

## What Guard publishes

`GET /v1/models` adds two fields to a model whose limits are set, beside `input_modalities`:

```json
{ "id": "seyali-cyber", "object": "model", "owned_by": "Cyber", "input_modalities": ["text"], "context_window": 16384, "max_output_tokens": 1024 }
```

A limit left unknown is left out. The desktop provider list (`GET /api/den/v1/llm-providers`) gives the same values as
the model's `limit: { "context": 16384, "output": 1024 }`.

Seyali Agent reads `context_window` and `max_output_tokens`. It also reads the names other OpenAI-compatible servers
use: `context_length` (OpenRouter, Together), `max_model_len` (vLLM) and `max_completion_tokens` (Groq, OpenRouter).

## What Guard enforces

For every request to a model with an output limit:

| The request asks for | Guard sends |
|---|---|
| more than the limit in `max_tokens` or `max_completion_tokens` | the limit, in that field |
| the limit or less | the request's value, unchanged |
| values in both fields | the smaller of the two and the limit, in both |
| no output limit | `max_tokens` set to the limit |

When the provider's **Refused fields** include `max_tokens`, the limit goes in `max_completion_tokens` instead, and the
other way round. A value the client set in a refused field still counts: Guard moves it to the field the provider
accepts. A provider that refuses both fields gets neither, so its own default applies. For OpenAI's Responses API the
limit goes out as `max_output_tokens`. Models without an output limit get the request as sent.

Guard does not check the prompt against the context window: it cannot count tokens as the model's server does. The
engine keeps the prompt within the window.

## What Seyali Agent does with a small window

With a 16,384-token window and a 1,024-token output limit:

* Every request asks for at most 1,024 tokens of output.
* Compaction starts when the prompt reaches 85% of the window (13,927 tokens), so the reply always has room.
* The summary request is aimed at the same 85%, never at the whole window less the reply, so a conversation that
  counts more tokens on the server than the engine estimates still fits. Its reply is held to the output limit.
* The text kept verbatim beside a summary is at most a quarter of the window (4,096 tokens), so the next request
  starts well below the point where it compacts again.
* One tool result, a file read or a search included, is cut to a fifth of the window (about 13 KB). The whole output
  is saved to a file the agent can read in parts.
* A server that refuses a request with "exceeds the model input budget" is treated as a full window: the engine
  compacts and sends the request again.

Windows of 64,000 tokens or more behave as before: these limits only apply below that size.

## What a 16k window still cannot do

* The system prompt and tool definitions take about 5,000 tokens of every request, a third of the window, so about
  9,000 tokens are left for the conversation. Two or three file reads fill it, and compaction runs every few steps.
* After a compaction, a tool result kept beside the summary is shortened to its first part. The agent reads the file
  again when it needs the rest.
* A read is cut at about 13 KB, under the 50 KB page the read tool describes. The cut result names the saved output.
* The summary is at most 1,024 tokens. A long task loses detail with each compaction.
* The output limit is a ceiling, not a promise that a reply that long arrives. At about 6 tokens a second, a
  90-second server deadline ends any reply past roughly 500 tokens, summaries included. Such a server needs a longer
  deadline, or a faster model for compaction (the `compaction` agent's model).
* The engine also writes a summary in the background when the conversation nears the threshold. On a server that runs
  one request at a time, that request waits behind the agent's.
