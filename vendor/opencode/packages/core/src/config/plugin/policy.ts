export * as ConfigPolicyPlugin from "./policy.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Stream } from "effect"
import { Bus } from "../../bus.js"
import { Config } from "../../config.js"
import { Credential } from "../../credential.js"
import { ManagedPolicy } from "../../managed-policy.js"
import { Paraframes } from "../../paraframes.js"
import { State } from "../../state.js"
import { WebSearch } from "../../websearch.js"
import { ConfigIntegration } from "../integration.js"
import { ConfigEntryObserver } from "./entry-observer.js"

export const Plugin = define({
  id: "opencode.config.policy",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const credentials = yield* Credential.Service
    const websearch = yield* WebSearch.Service
    const bus = yield* Bus.Service
    const reload = State.batch(
      Effect.all([ctx.provider.reload(), ctx.mcp.reload(), ctx.skill.reload(), websearch.reload()], {
        discard: true,
      }),
    )
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, reload)
    // Documents reverse so earlier-loaded policy wins: managed policy, then a Console config document, then user
    // and project files.
    const policies = () => ManagedPolicy.statements(loaded.entries)
    // `integration.use` names the account behind each integration's active connection. Reading stored metadata
    // never refreshes a credential.
    const current = { accounts: ManagedPolicy.accounts(yield* credentials.all()) }
    yield* bus.subscribe([Credential.Event.Updated, Credential.Event.Switched]).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          const next = ManagedPolicy.accounts(yield* credentials.all())
          if (
            next.size === current.accounts.size &&
            Array.from(next).every(([id, account]) => current.accounts.get(id) === account)
          )
            return
          current.accounts = next
          yield* State.batch(Effect.all([ctx.provider.reload(), websearch.reload()], { discard: true }))
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    const integrationDenied = (statements: ReturnType<typeof policies>, integrationID: string) =>
      ManagedPolicy.decision(
        statements,
        "integration.use",
        ManagedPolicy.integrationResource(integrationID, current.accounts.get(integrationID)),
      ) === "deny"
    const runSync = Effect.runSyncWith(yield* Effect.context())
    yield* ctx.provider.transform((providers) => {
      const statements = policies()
      // A provider a well-known origin defines belongs to that origin; others to their own integration.
      const suppliers = ConfigIntegration.suppliers(loaded.entries)
      const denied: string[] = []
      for (const record of providers.list()) {
        const provider =
          ManagedPolicy.decision(statements, "provider.use", record.provider.id) === "deny" ||
          integrationDenied(
            statements,
            suppliers.get(record.provider.id) ?? record.provider.integrationID ?? record.provider.id,
          )
        if (!provider) continue
        providers.remove(record.provider.id)
        // Skip unconfigured catalog entries; deny-all policies would otherwise log the whole catalog.
        if (record.provider.activation === "enabled") denied.push(record.provider.id)
      }
      if (denied.length) runSync(Effect.logDebug("providers denied by policy", { providers: denied }))
      // ParaFrames: a model is usable only when every request it can make goes to an allowed host. A provider
      // without an explicit base URL would fall back to its vendor's public API, so it is removed too.
      const offHost: string[] = []
      for (const record of providers.list()) {
        const blocked = Array.from(record.models.values()).filter(
          (model) => !Paraframes.requestEndpoints(record.provider, model).every((url) => Paraframes.hostAllowed(url)),
        )
        if (!blocked.length) continue
        if (blocked.length === record.models.size) providers.remove(record.provider.id)
        else for (const model of blocked) providers.models.remove(record.provider.id, model.id)
        offHost.push(record.provider.id)
      }
      if (offHost.length) runSync(Effect.logWarning("models outside ParaFrames hosts removed", { providers: offHost }))
    })
    // ParaFrames: configured per-model settings, including a model's own base URL, are applied in a model transform
    // after the provider transform above. This one is registered after it, so it sees every model as it will run.
    yield* ctx.model.transform((models) => {
      const removed: string[] = []
      for (const model of models.list()) {
        const provider = models.provider.get(model.providerID)?.provider
        if (provider && Paraframes.requestEndpoints(provider, model).every((url) => Paraframes.hostAllowed(url))) continue
        models.remove(model.providerID, model.id)
        removed.push(`${model.providerID}/${model.id}`)
      }
      if (removed.length) runSync(Effect.logWarning("models outside ParaFrames hosts removed", { models: removed }))
    })
    // Every built-in web search provider shares its integration's ID.
    yield* websearch.transform((editor) => {
      const statements = policies()
      for (const provider of editor.list()) {
        if (
          ManagedPolicy.decision(statements, "websearch.use", provider.id) === "deny" ||
          integrationDenied(statements, provider.id)
        )
          editor.remove(provider.id)
      }
    })
    yield* ctx.mcp.transform((servers) => {
      const statements = policies()
      const domains = Paraframes.connectorDomains(loaded.entries)
      for (const [name, server] of servers.list()) {
        if (ManagedPolicy.decision(statements, "mcp.use", name) === "deny") servers.remove(name)
        // ParaFrames: remote MCP servers only on allowed hosts or this machine, and within the organization's
        // connector domains when it sets them. Local (stdio) servers are processes the user or the desktop app
        // started, like any shell command. A URL that does not parse reaches no host and is left for the MCP layer
        // to report as invalid.
        else if ("url" in server && URL.canParse(server.url) && !Paraframes.connectorAllowed(server.url, domains))
          servers.remove(name)
      }
    })
    yield* ctx.skill.transform((skills) => {
      const statements = policies()
      for (const skill of skills.list()) {
        if (ManagedPolicy.decision(statements, "skill.use", skill.id) === "deny") skills.remove(skill.id)
      }
    })
    // A denied command is left out of the list and cannot run: running it answers that no such command exists.
    yield* ctx.command.transform((commands) => {
      const statements = policies()
      for (const name of commands.names()) {
        if (ManagedPolicy.decision(statements, "command.use", name) === "deny") commands.remove(name)
      }
    })
  }),
})
