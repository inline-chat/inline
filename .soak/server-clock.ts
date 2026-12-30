// Loaded into the test server before everything else (SOAK_SERVER_CLOCK=seconds): its clock is that far off, so to everyone who connects their own clock is wrong by as much.
const off = Number(process.env.SOAK_SERVER_CLOCK ?? 0) * 1000, Real = Date, now = Real.now.bind(Real)
if (off) globalThis.Date = new Proxy(Real, {
  construct: (target, args, self) => Reflect.construct(target, args.length ? args : [now() + off], self === globalThis.Date ? target : self),
  apply: () => new Real(now() + off).toString(),
  get: (target, key) => (key === "now" ? () => now() + off : Reflect.get(target, key)),
})
