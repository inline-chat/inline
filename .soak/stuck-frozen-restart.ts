Object.assign(process.env, { SOAK_FREEZE: "1", SOAK_RESTART_FIRST: "1" }); await import("./stuck.ts")
