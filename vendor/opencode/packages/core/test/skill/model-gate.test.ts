import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Skill } from "@opencode/core/skill"
import { SkillInstructions } from "@opencode/core/skill/instructions"
import { SkillModelGate } from "@opencode/core/skill/model-gate"
import { SkillFile } from "@opencode/core/config/plugin/skill-file"
import { SkillTool } from "@opencode/core/tool/plugin/skill"
import { Tool } from "@opencode/core/tool"
import { it } from "../lib/effect"
import { readInitial, readUpdate } from "../lib/instructions"
import { permissionLayer } from "../lib/permission"
import { tmpdirScoped } from "../fixture/tmpdir"
import { executeTool, registerToolPlugin, toolIdentity, toolNodeReplacements } from "../lib/tool"

const cyber = { providerID: "paraframes", id: "seyali-cyber" }
const coder = { providerID: "paraframes", id: "qwen-coder" }

const scan = Skill.Info.make({
  id: Skill.ID.make("security-scan"),
  name: Skill.Name.make("security-scan"),
  description: "Defensive security review",
  models: ["paraframes/seyali-cyber"],
  path: AbsolutePath.make(path.resolve("/skills/security-scan/SKILL.md")),
  content: "Scan first",
})
const notes = Skill.Info.make({
  id: Skill.ID.make("notes"),
  name: Skill.Name.make("notes"),
  description: "Release notes",
  path: AbsolutePath.make(path.resolve("/skills/notes/SKILL.md")),
  content: "Write notes",
})

describe("SkillModelGate", () => {
  it.effect("reads models from SKILL.md frontmatter as a list or a comma-separated string", () =>
    Effect.sync(() => {
      const listed = SkillFile.parse("/skills", "/skills/a/SKILL.md", "---\nname: a\nmodels: [paraframes/seyali-cyber, seyali-cyber-large]\n---\nBody")
      expect(listed._tag === "Parsed" && listed.skill.models).toEqual(["paraframes/seyali-cyber", "seyali-cyber-large"])
      const joined = SkillFile.parse("/skills", "/skills/b/SKILL.md", "---\nname: b\nmodels: \"seyali-cyber, \"\n---\nBody")
      expect(joined._tag === "Parsed" && joined.skill.models).toEqual(["seyali-cyber"])
      const open = SkillFile.parse("/skills", "/skills/c/SKILL.md", "---\nname: c\n---\nBody")
      expect(open._tag === "Parsed" && open.skill.models).toBeUndefined()
    }),
  )

  it.effect("matches a model by provider and ID or by bare ID, and offers nothing restricted to an unknown model", () =>
    Effect.sync(() => {
      expect(SkillModelGate.allows(scan, cyber)).toBe(true)
      expect(SkillModelGate.allows(scan, { providerID: "lpr_seyali", id: "seyali-cyber" })).toBe(false)
      expect(SkillModelGate.allows({ models: ["seyali-cyber"] }, { providerID: "lpr_seyali", id: "seyali-cyber" })).toBe(true)
      expect(SkillModelGate.allows(scan, coder)).toBe(false)
      expect(SkillModelGate.allows(scan, undefined)).toBe(false)
      expect(SkillModelGate.allows(notes, undefined)).toBe(true)
    }),
  )

  it.effect("lists a restricted skill only to its models and re-lists it when the model changes", () => {
    const policy = PermissionPolicy.fromRules(Agent.Info.default(Agent.ID.make("build")).permissions)
    const layer = AppNodeBuilder.build(SkillInstructions.node, [
      Skill.node.replace(Layer.mock(Skill.Service, { list: () => Effect.succeed([scan, notes]) })),
    ])
    return Effect.gen(function* () {
      const instructions = yield* SkillInstructions.Service
      const asCoder = yield* instructions.load(policy, coder).pipe(Effect.flatMap(readInitial))
      expect(asCoder.text).toContain("<id>notes</id>")
      expect(asCoder.text).not.toContain("security-scan")

      const switched = yield* instructions.load(policy, cyber).pipe(Effect.flatMap((context) => readUpdate(context, asCoder)))
      expect(switched.text).toContain("New skills are available")
      expect(switched.text).toContain("<id>security-scan</id>")

      const back = yield* instructions.load(policy, coder).pipe(Effect.flatMap((context) => readUpdate(context, switched)))
      expect(back.text).toBe("The following skill IDs are no longer available and must not be used: security-scan.")

      const unknown = yield* instructions.load(policy).pipe(Effect.flatMap(readInitial))
      expect(unknown.text).not.toContain("security-scan")
    }).pipe(Effect.provide(layer))
  })

  const skillToolNode = makeLocationNode({
    name: "test/skill-model-gate-tool",
    layer: Layer.effectDiscard(registerToolPlugin(SkillTool.Plugin)),
    deps: [Tool.node, FSUtil.node, Skill.node, Permission.node],
  })

  it.live("refuses a restricted skill by name for other models and loads it after a switch to a listed model", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const directory = path.join(tmp.path, "security-scan")
          yield* Effect.promise(() => fs.mkdir(directory, { recursive: true }))
          yield* Effect.promise(() => fs.writeFile(path.join(directory, "SKILL.md"), "unused"))
          const local = { ...scan, path: AbsolutePath.make(path.join(directory, "SKILL.md")) }
          const skills = Layer.mock(Skill.Service, {
            get: (id) => Effect.succeed(id === local.id ? local : undefined),
            resolve: (id) => Effect.succeed(id === local.id ? local : undefined),
            instructions: () => Effect.succeed(local.content),
            files: () => Effect.undefined,
            approval: (id) => Effect.succeed({ resources: [id], save: [id] }),
            list: () => Effect.succeed([local]),
          })
          const layer = AppNodeBuilder.build(LayerNode.group([Tool.node, skillToolNode]), [
            ...toolNodeReplacements(permissionLayer({ assert: () => Effect.void })),
            Skill.node.replace(skills),
          ])
          const sessionID = Session.ID.make("ses_skill_model_gate")
          const call = (id: string) => ({
            sessionID,
            ...toolIdentity,
            call: { type: "tool-call" as const, id, name: "skill", input: { id: "security-scan" } },
          })
          return yield* Effect.gen(function* () {
            const registry = yield* Tool.Service
            const refused = { status: "error", error: { type: "tool.execution", message: "Unable to load skill security-scan" } } as const

            expect(yield* executeTool(registry, call("call-no-model"))).toEqual(refused)
            yield* SkillModelGate.record(sessionID, coder)
            expect(yield* executeTool(registry, call("call-coder"))).toEqual(refused)
            yield* SkillModelGate.record(sessionID, cyber)
            expect(yield* executeTool(registry, call("call-cyber"))).toMatchObject({ status: "completed" })
            yield* SkillModelGate.record(sessionID, coder)
            expect(yield* executeTool(registry, call("call-coder-again"))).toEqual(refused)
          }).pipe(Effect.provide(layer))
        }),
      ),
    ),
  )
})
