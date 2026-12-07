import { z } from "zod";

// Initialize Zod's lazy constructor before the MCP and Better Auth import cycle.
z.object({});
