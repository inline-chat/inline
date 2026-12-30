Object.assign(process.env, { SOAK_FREEZE: "1" }); await import("./stuck.ts")
