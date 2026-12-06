import { describe, expect, test } from "bun:test"
import {
  PACKAGE_CONFIGS,
  expectedDistTag,
  isRegistryNotFound,
  parseReleaseArgs,
  parseWorkflowRunUrl,
  resolveDistTag,
  stageAgainstRegistry,
  validateManifest,
} from "./release-npm"

describe("release npm arguments", () => {
  test("parses a package with safety and dispatch options", () => {
    expect(
      parseReleaseArgs([
        "hermes-agent",
        "--version",
        "0.0.6",
        "--tag",
        "latest",
        "--no-watch",
        "--yes",
      ]),
    ).toEqual({
      packageKey: "hermes-agent",
      requestedVersion: "0.0.6",
      requestedTag: "latest",
      dryRun: false,
      watch: false,
      yes: true,
    })
  })

  test("rejects unsupported packages and missing flag values", () => {
    expect(() => parseReleaseArgs(["unknown"])).toThrow("Unsupported package key")
    expect(() => parseReleaseArgs(["openclaw", "--tag"])).toThrow("--tag requires a value")
  })
})

describe("release npm dist-tags", () => {
  test("derives stable and prerelease tags", () => {
    expect(expectedDistTag("1.2.3")).toBe("latest")
    expect(expectedDistTag("1.2.3-alpha.4")).toBe("alpha")
    expect(expectedDistTag("1.2.3-beta.1")).toBe("beta")
    expect(expectedDistTag("1.2.3-next.2")).toBe("next")
  })

  test("rejects malformed versions, unsupported channels, and tag mismatches", () => {
    expect(() => expectedDistTag("1.2")).toThrow("Invalid canonical release version")
    expect(() => expectedDistTag("1.2.3-rc.1")).toThrow("Unsupported npm prerelease channel: rc")
    expect(() => resolveDistTag("1.2.3-alpha.1", "latest")).toThrow(
      "must use the alpha dist-tag",
    )
  })
})

describe("release npm manifest", () => {
  const config = PACKAGE_CONFIGS["hermes-agent"]
  const manifest = {
    name: config.name,
    version: "0.0.6",
    repository: {
      type: "git",
      url: "git+https://github.com/inline-chat/inline.git",
      directory: config.directory,
    },
    publishConfig: { access: "public" },
  }

  test("takes the requested tag version without changing the trusted source manifest", () => {
    expect(validateManifest(config, manifest, "0.0.7-alpha.1")).toBe("0.0.7-alpha.1")
    expect(manifest.version).toBe("0.0.6")
  })

  test("rejects private, mismatched, and incorrectly sourced packages", () => {
    expect(() => validateManifest(config, { ...manifest, private: true })).toThrow("marked private")
    expect(() =>
      validateManifest(config, {
        ...manifest,
        repository: { ...manifest.repository, directory: "other" },
      }),
    ).toThrow("repository directory")
    expect(() =>
      validateManifest(config, { ...manifest, publishConfig: { access: "restricted" } }),
    ).toThrow("publishConfig.access must be public")
  })
})

test("parses the workflow run URL emitted by gh", () => {
  expect(
    parseWorkflowRunUrl("https://github.com/inline-chat/inline/actions/runs/30258929111\n"),
  ).toEqual({
    id: 30258929111,
    url: "https://github.com/inline-chat/inline/actions/runs/30258929111",
  })
  expect(parseWorkflowRunUrl("workflow queued")).toBeUndefined()
})

test("recognizes an unpublished package as missing registry state", () => {
  expect(isRegistryNotFound("npm error code E404\nNot Found")).toBe(true)
  expect(isRegistryNotFound("No match found for version 1.2.3")).toBe(false)
  expect(isRegistryNotFound("npm error code E401\nUnauthorized")).toBe(false)
})

test("uses allowlisted package release tags", async () => {
  const workflow = await Bun.file(new URL("../.github/workflows/npm-publish.yml", import.meta.url)).text()
  for (const config of Object.values(PACKAGE_CONFIGS)) expect(workflow).toContain(`'${config.key}-v*'`)
  expect(workflow).toContain("scripts/ci/assert-release-commit.mjs")
  expect(workflow).not.toContain("workflow_dispatch:")
})

describe("release npm registry preflight", () => {
  const sha = "a".repeat(40)

  test("stages the candidate with the release identity it will be tagged with", async () => {
    const calls: unknown[] = []
    await stageAgainstRegistry("/repo", "openclaw", "1.0.0-alpha.6", sha, async (options, context) => {
      calls.push({ ...options, outputDir: typeof options.outputDir, context })
      return undefined as never
    })
    expect(calls).toEqual([{
      packageKey: "openclaw",
      version: "1.0.0-alpha.6",
      tag: "openclaw-v1.0.0-alpha.6",
      sha,
      outputDir: "string",
      context: { repoRoot: "/repo" },
    }])
  })

  test("stops before tagging when a declared dependency lacks what the source imports", async () => {
    const failing = async () => {
      throw new Error('No matching export in "@inline-chat/realtime-sdk" for import "InlineResponseUi"')
    }
    await expect(stageAgainstRegistry("/repo", "openclaw", "1.0.0-alpha.6", sha, failing)).rejects.toThrow(
      "openclaw@1.0.0-alpha.6 does not build against its published dependencies; release those first.",
    )
  })

  test("leaves Hermes to its own staging helper", async () => {
    await stageAgainstRegistry("/repo", "hermes-agent", "1.2.9", sha, async () => {
      throw new Error("must not stage")
    })
  })
})
