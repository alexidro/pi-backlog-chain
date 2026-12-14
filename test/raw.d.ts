/** Vitest (through Vite) loads `?raw` imports as the file text; tests use them to read the shipped templates. */
declare module "*.md?raw" {
  const text: string;
  export default text;
}
