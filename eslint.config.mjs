import eslint from "@eslint/js";
import eslintConfigPrettier from "eslint-config-prettier";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      ".artifacts/**",
      ".codex-dxc-rewrite/**",
      ".playwright-cli/**",
      "acceptance-runs/**",
      "output/**",
      "**/coverage/**",
      "**/demos/**",
      "**/dist/**",
      "**/node_modules/**",
      "eslint.config.mjs",
      "skills/**/*.cjs",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: {
        project: ["./tsconfig.tests.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": [
        "error",
        {
          prefer: "type-imports",
        },
      ],
      "@typescript-eslint/no-misused-promises": [
        "error",
        {
          checksVoidReturn: false,
        },
      ],
    },
  },
  {
    ...tseslint.configs.disableTypeChecked,
    files: ["deploy/**/*.cjs", "scripts/**/*.mjs"],
  },
  eslintConfigPrettier,
);
