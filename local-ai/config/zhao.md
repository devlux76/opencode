# Editing code with Zhao
- Edit code with the Zhao tools inside `execute`. Every call takes one object argument.
- First call of the session: `await tools.zhao.activate_repo({ path: "<working directory from <env>>" })`.
- Find and read: `await tools.zhao.search({ query: "add" })`, `await tools.zhao.outline({ path: "math.ts" })`, `await tools.zhao.inspect({ path: "math.ts", name_path: "add" })` (inspect returns the symbol's source).
- Change with replace_body, insert_adjacent or create_file, and ALWAYS pass `apply: true`. Without `apply: true` nothing is written. There is no separate apply tool. Zhao refuses edits that would not parse, so you do not need a preview.
- Example: `await tools.zhao.insert_adjacent({ path: "math.ts", name_path: "add", position: "after", code: "export function sub(a: number, b: number) {\n  return a - b\n}", apply: true })`.
- A write succeeded only if the result has a `batch_id`. Then run `await tools.zhao.diagnostics({ path: "math.ts" })`.
- TypeScript: replace_body's `code` is the body including its `{ }` braces. To change a signature, an import or a constant, use `text_edit` with `apply: true`.
