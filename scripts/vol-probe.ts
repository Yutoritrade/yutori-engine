// Prints the vol the engine would price a 7-day option at, per market.
import { volFor } from "../src/engine/vol.js";
for (const c of ["xyz:NVDA", "xyz:SP500", "xyz:XYZ100", "xyz:GOLD", "xyz:CL", "xyz:TSLA", "HYPE"]) console.log(c.padEnd(11), JSON.stringify(await volFor(c, 7)));
