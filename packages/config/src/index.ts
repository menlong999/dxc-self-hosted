export type EnvironmentSource = Readonly<Record<string, string | undefined>>;
export class ConfigValidationError extends Error {
  readonly variables: readonly string[];

  constructor(variables: readonly string[]) {
    const sortedVariables = [...new Set(variables)].sort();
    super(`Invalid configuration variables: ${sortedVariables.join(", ")}`);
    this.name = "ConfigValidationError";
    this.variables = Object.freeze(sortedVariables);
  }
}
import { loadSelfHostConfig } from "./self-host.js";
export { loadSelfHostConfig };
export type ServerConfig = ReturnType<typeof loadSelfHostConfig>;
