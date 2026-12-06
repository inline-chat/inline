import { describe, expect, it } from "vitest"
import { contentSecurityPolicy } from "../../tooling/hosting-headers"
import { SCRIPT_URL_POLICY_NAME } from "../sw/trusted-script-url"
import { TEMPLATE_POLICY_NAME, templatePolicy } from "./trusted-templates"

const directive = (name: string) =>
  contentSecurityPolicy({ extraConnect: [] })
    .split("; ")
    .find((part) => part.startsWith(`${name} `))

describe("Trusted Types in the content policy", () => {
  it("enforces them and lists exactly the app's named policies, no default", () => {
    expect(directive("require-trusted-types-for")).toBe("require-trusted-types-for 'script'")
    const names = directive("trusted-types")?.split(" ").slice(1)
    expect(names?.sort()).toEqual([SCRIPT_URL_POLICY_NAME, TEMPLATE_POLICY_NAME].sort())
  })
})

describe("the template policy", () => {
  it("is created under its listed name and passes Solid's template HTML through", () => {
    const created: { name: string; createHTML(html: string): string }[] = []
    const policy = templatePolicy({
      createPolicy(name, rules) {
        created.push({ name, createHTML: rules.createHTML })
        return { createHTML: rules.createHTML }
      },
    })
    expect(created.map((entry) => entry.name)).toEqual([TEMPLATE_POLICY_NAME])
    expect(policy?.createHTML("<div><b></b></div>")).toBe("<div><b></b></div>")
  })

  it("is absent where the browser has no Trusted Types, so Solid uses plain strings", () => {
    expect(templatePolicy(undefined)).toBeUndefined()
  })
})
