/**
 * Host half of the task-progress bundle.
 *
 * All rendering lives in the Client module (`client.js`), which reads the
 * `todos` session projection that `@deepseek-ai/dsh-tool-todo` already keeps.
 * The Host row exists so the bundle has an activatable entry and the Web app
 * loads the Client half; it registers no service, tool, or session event.
 */
export function apply() {}
