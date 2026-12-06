import { describe, expect, it, test } from "bun:test"
import { validateDevelopmentResetTarget, validateLocalDatabaseTarget } from "./reset-db"

const developmentEnvironment = {
  nodeEnv: "development",
  ci: undefined,
}

describe("development database reset guard", () => {
  it.each([
    "postgres://localhost:5432/inline_dev",
    "postgres://127.0.0.1:5432/inline_dev",
    "postgres://[::1]:5432/inline_dev",
  ])("allows the exact local development database at %s", (databaseUrl) => {
    expect(
      validateDevelopmentResetTarget(databaseUrl, developmentEnvironment),
    ).toBe(databaseUrl)
  })

  it("rejects a remote database", () => {
    expect(() =>
      validateDevelopmentResetTarget(
        "postgres://db.example.com:5432/inline_dev",
        developmentEnvironment,
      ),
    ).toThrow("Refusing to reset a database on non-local host 'db.example.com'.")
  })

  it("rejects a different local database", () => {
    expect(() =>
      validateDevelopmentResetTarget(
        "postgres://localhost:5432/inline_staging",
        developmentEnvironment,
      ),
    ).toThrow("Refusing to reset database 'inline_staging'; expected 'inline_dev'.")
  })

  it("rejects production and CI", () => {
    expect(() =>
      validateDevelopmentResetTarget("postgres://localhost/inline_dev", {
        nodeEnv: "production",
      }),
    ).toThrow("Refusing to reset a database in production or CI.")

    expect(() =>
      validateDevelopmentResetTarget("postgres://localhost/inline_dev", {
        nodeEnv: "development",
        ci: "true",
      }),
    ).toThrow("Refusing to reset a database in production or CI.")
  })

  it("rejects a missing or malformed URL", () => {
    expect(() =>
      validateDevelopmentResetTarget(undefined, developmentEnvironment),
    ).toThrow("DATABASE_URL is not defined.")
    expect(() =>
      validateDevelopmentResetTarget("not a URL", developmentEnvironment),
    ).toThrow("DATABASE_URL must be a valid URL.")
    expect(() =>
      validateDevelopmentResetTarget(
        "https://localhost/inline_dev",
        developmentEnvironment,
      ),
    ).toThrow("DATABASE_URL must use the postgres or postgresql protocol.")
  })
})

describe("validateLocalDatabaseTarget", () => {
  const local = { nodeEnv: "development" }

  test("allows any database on this machine", () => {
    expect(validateLocalDatabaseTarget("postgres://me@localhost:5432/inline_test", "push the schema to", local).pathname)
      .toBe("/inline_test")
    expect(validateLocalDatabaseTarget("postgresql://127.0.0.1/scratch", "push the schema to", local).hostname)
      .toBe("127.0.0.1")
  })

  test("refuses remote hosts, production and CI, naming the command", () => {
    expect(() => validateLocalDatabaseTarget("postgres://db.example.com/inline", "push the schema to", local))
      .toThrow("Refusing to push the schema to a database on non-local host 'db.example.com'.")
    expect(() => validateLocalDatabaseTarget("postgres://localhost/inline", "push the schema to", { nodeEnv: "production" }))
      .toThrow("Refusing to push the schema to a database in production or CI.")
    expect(() => validateLocalDatabaseTarget("postgres://localhost/inline", "push the schema to", { ci: "true" }))
      .toThrow("production or CI")
    expect(() => validateLocalDatabaseTarget(undefined, "push the schema to", local)).toThrow("DATABASE_URL is not defined.")
    expect(() => validateLocalDatabaseTarget("postgres://localhost/inline?host=db.example.com", "push the schema to", local))
      .toThrow("Refusing to push the schema to a database chosen by the 'host' URL parameter.")
    expect(() => validateLocalDatabaseTarget("postgres://localhost/inline?hostaddr=10.0.0.5", "push the schema to", local))
      .toThrow("'hostaddr' URL parameter")
  })
})
