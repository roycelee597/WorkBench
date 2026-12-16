import { readFileSync } from "node:fs";
import { defineConfig, mergeConfig } from "vite";
import desktop from "../../vite.config.ts";

const fixtureId = "virtual:general-layout-fixture";
const resolvedFixtureId = `\0${fixtureId}`;

export default mergeConfig(
  desktop,
  defineConfig({
    plugins: [
      {
        name: "general-layout-fixture",
        resolveId(id) {
          if (id === fixtureId) return resolvedFixtureId;
        },
        load(id) {
          if (id === resolvedFixtureId) {
            return readFileSync(new URL("./fixture.mjs", import.meta.url), "utf8");
          }
        },
        transform(source, id) {
          if (id.endsWith("/src/main.tsx")) return `import '${fixtureId}';\n${source}`;
        },
      },
    ],
  }),
);
