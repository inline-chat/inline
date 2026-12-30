// New threads only, all around the moment the bridge stops.
Object.assign(process.env, { SOAK_WHERE: "thread", SOAK_ROUNDS: process.env.SOAK_ROUNDS ?? "100", SOAK_WAITS: process.env.SOAK_WAITS ?? "0,100,200,300,400,500,700,1000,1500,2000" })
await import("./starting.ts")
