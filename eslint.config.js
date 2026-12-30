import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default [
  {
    ignores: [
      "dist/**",
      ".icp/**",
      "target/**",
      "node_modules/**",
      ".generated/**",
      ".vercel/**",
      "public/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  { languageOptions: { globals: globals.node } },
  {
    files: ["src/site/**/*.js", "src/pages/**/*.js", "public/guide.js"],
    languageOptions: { globals: globals.browser },
  },
];
