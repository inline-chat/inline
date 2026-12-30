// The chat with the bot only, all around the moment the bridge stops and starts.
Object.assign(process.env, { SOAK_WHERE: "dm", SOAK_ROUNDS: process.env.SOAK_ROUNDS ?? "150", SOAK_WAITS: process.env.SOAK_WAITS ?? "0,100,200,300,400,600,800,1000,1300,1600,2000,2500" })
await import("./starting.ts")
